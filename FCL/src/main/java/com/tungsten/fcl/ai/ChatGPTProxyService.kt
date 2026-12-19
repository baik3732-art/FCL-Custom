package com.tungsten.fcl.ai

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager.NameNotFoundException
import android.net.ConnectivityManager
import android.net.IpPrefix
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.ProxyInfo
import android.os.Handler
import android.os.Looper
import android.net.VpnService
import android.system.OsConstants
import android.os.Build
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Log
import io.nekohasekai.libbox.CommandServer
import io.nekohasekai.libbox.CommandServerHandler
import io.nekohasekai.libbox.ConnectionOwner
import io.nekohasekai.libbox.InterfaceUpdateListener
import io.nekohasekai.libbox.Libbox
import io.nekohasekai.libbox.NetworkInterfaceIterator
import io.nekohasekai.libbox.OverrideOptions
import io.nekohasekai.libbox.PlatformInterface
import io.nekohasekai.libbox.SetupOptions
import io.nekohasekai.libbox.StatusMessage
import io.nekohasekai.libbox.SystemProxyStatus
import io.nekohasekai.libbox.TunOptions
import io.nekohasekai.libbox.WIFIState
import io.nekohasekai.libbox.StringIterator
import io.nekohasekai.libbox.NetworkInterface as LibboxNetworkInterface
import java.lang.reflect.InvocationHandler
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.io.File
import java.net.InetAddress
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.UnknownHostException
import java.net.NetworkInterface as AndroidNetworkInterface
import java.util.Collections
import java.util.concurrent.Executors

/**
 * Hosts the user-started ChatGPT sing-box session and its Android TUN interface.
 * This is a separate VPN backend from Terracotta/EasyTier; Android permits only one
 * active VPN at a time, so callers must handle the existing VPN conflict explicitly.
 */
class ChatGPTProxyService : VpnService() {
    private var commandServer: CommandServer? = null
    @Volatile private var vpnInterface: ParcelFileDescriptor? = null
    private val lock = Any()
    private val stateLock = Any()
    private val configureExecutor = Executors.newSingleThreadExecutor()
    @Volatile private var latestRequestId = 0L
    @Volatile private var interfaceMonitorCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var monitoredInterfaceListener: InterfaceUpdateListener? = null
    // Must be the selected physical underlay, never Android's VPN default network.
    @Volatile private var defaultAndroidNetwork: Network? = null
    @Volatile private var ownTunInterfaceName: String = ""
    private val trafficDiagnosticLock = Any()
    private var lastTrafficSnapshot = ""
    private var lastTrafficLogAt = 0L

    override fun onCreate() {
        super.onCreate()
        serviceInstanceActive = true
        recordDiagnostic(this, "service.onCreate")
        createNotificationChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        recordDiagnostic(this, "service.onStartCommand", "action=${intent?.action ?: "null"}")
        when (intent?.action) {
            ACTION_CONFIGURE -> {
                val config = intent.getStringExtra(EXTRA_CONFIG)
                val requestId = intent.getLongExtra(EXTRA_REQUEST_ID, 0L)
                synchronized(stateLock) {
                    latestRequestId = requestId
                    setStateLocked(STATE_CONNECTING, "", requestId)
                }
                if (config.isNullOrBlank()) {
                    setStateForRequest(requestId, STATE_ERROR, "Missing node configuration")
                    return START_NOT_STICKY
                }
                // A single worker serializes configure/stop operations. Older work cannot
                // race a newer node selection and overwrite its state.
                configureExecutor.execute {
                    try {
                        configure(config)
                        // Core reload/TUN establishment is only a transport-ready stage.
                        // The manager must pass an actual routed HTTPS probe before the UI
                        // may report a fully connected session.
                        setStateForRequest(requestId, STATE_CORE_READY, "")
                    } catch (e: Throwable) {
                        Log.e(TAG, "Failed to start local sing-box proxy", e)
                        recordDiagnostic(this, "configure.failed", e)
                        if (isCurrentRequest(requestId)) {
                            stopCore()
                            setStateForRequest(requestId, STATE_ERROR,
                                e.message ?: e.javaClass.simpleName)
                        }
                    }
                }
            }
            ACTION_STOP -> {
                val requestId = synchronized(stateLock) {
                    val next = latestRequestId + 1L
                    latestRequestId = next
                    setStateLocked(STATE_DISCONNECTING, "", next)
                    next
                }
                configureExecutor.execute {
                    stopCore()
                    setStateForRequest(requestId, STATE_DISCONNECTED, "")
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun configure(config: String) {
        synchronized(lock) {
            recordDiagnostic(this, "libbox.setup.begin")
            setupLibbox()
            recordDiagnostic(this, "libbox.setup.done")
            var server = commandServer
            if (server == null) {
                recordDiagnostic(this, "commandServer.create.begin")
                server = checkNotNull(Libbox.newCommandServer(createCommandHandler(), createPlatformInterface()))
                recordDiagnostic(this, "commandServer.create.done")
                try {
                    recordDiagnostic(this, "commandServer.start.begin")
                    server.start()
                    recordDiagnostic(this, "commandServer.start.done")
                } catch (e: Throwable) {
                    server.close()
                    throw e
                }
                commandServer = server
            } else {
                try {
                    server.closeService()
                } catch (e: Exception) {
                    Log.w(TAG, "Unable to close previous proxy instance before reload", e)
                }
            }
            // Only report a live core after libbox accepts the configured local proxy.
            proxyCoreRunning = false
            recordDiagnostic(this, "singbox.reload.begin", "configChars=${config.length}")
            server.startOrReloadService(config, OverrideOptions())
            recordDiagnostic(this, "singbox.reload.done")
            proxyCoreRunning = true
        }
    }

    private fun setupLibbox() {
        if (libboxReady) return
        synchronized(ChatGPTProxyService::class.java) {
            if (libboxReady) return
            val options = SetupOptions().apply {
                basePath = filesDir.absolutePath
                workingPath = (getExternalFilesDir(null) ?: filesDir).absolutePath
                tempPath = cacheDir.absolutePath
            }
            Libbox.setup(options)
            libboxReady = true
        }
    }

    private fun createCommandHandler(): CommandServerHandler {
        val proxy = Proxy.newProxyInstance(
            CommandServerHandler::class.java.classLoader,
            arrayOf(CommandServerHandler::class.java),
            InvocationHandler { _, method, args ->
                when (method.name) {
                    "getSystemProxyStatus" -> SystemProxyStatus()
                    "serviceStop" -> {
                        val state = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .getString(KEY_STATE, STATE_DISCONNECTED)
                        // sing-box can call serviceStop before Android's TUN descriptor
                        // has been closed. Preserve the disconnecting barrier until cleanup ends.
                        if (state != STATE_DISCONNECTING
                            && state != STATE_CONNECTING
                            && state != STATE_CORE_READY) {
                            setState(STATE_DISCONNECTED, "")
                        }
                        null
                    }
                    "serviceReload", "setSystemProxyEnabled" -> null
                    "writeStatus" -> {
                        val status = args?.firstOrNull() as? StatusMessage
                        if (status != null) recordTrafficStatus(status)
                        null
                    }
                    else -> defaultValue(method)
                }
            }
        )
        return proxy as CommandServerHandler
    }

    private fun recordTrafficStatus(status: StatusMessage) {
        val snapshot = "available=${status.trafficAvailable}" +
            " up=${status.uplink} down=${status.downlink}" +
            " upTotal=${status.uplinkTotal} downTotal=${status.downlinkTotal}"
        val now = System.currentTimeMillis()
        synchronized(trafficDiagnosticLock) {
            if (snapshot == lastTrafficSnapshot || now - lastTrafficLogAt < 1000L) return
            lastTrafficSnapshot = snapshot
            lastTrafficLogAt = now
        }
        recordDiagnostic(this, "traffic.status", snapshot)
    }

    private fun createPlatformInterface(): PlatformInterface {
        val proxy = Proxy.newProxyInstance(
            PlatformInterface::class.java.classLoader,
            arrayOf(PlatformInterface::class.java),
            InvocationHandler { proxyObject, method, args ->
                if (method.declaringClass == Any::class.java) {
                    return@InvocationHandler when (method.name) {
                        "hashCode" -> System.identityHashCode(proxyObject)
                        "equals" -> proxyObject === args?.firstOrNull()
                        "toString" -> "FCL ChatGPT global VPN platform"
                        else -> null
                    }
                }
                when (method.name) {
                    "underNetworkExtension",
                    "underAppStore",
                    "includeAllNetworks",
                    "usePlatformShell",
                    "usePlatformBridge",
                    "usePlatformAutoRedirect" -> false
                    "getInterfaces" -> getNetworkInterfaces()
                    "readWIFIState" -> WIFIState("", "")
                    "localDNSTransport" -> createLocalDnsTransport()
                    "startDefaultInterfaceMonitor" -> {
                        val listener = args?.firstOrNull() as? InterfaceUpdateListener
                            ?: throw IllegalArgumentException("Missing default-interface listener")
                        startDefaultInterfaceMonitor(listener)
                        null
                    }
                    "closeDefaultInterfaceMonitor" -> {
                        val listener = args?.firstOrNull() as? InterfaceUpdateListener
                        closeDefaultInterfaceMonitor(listener)
                        null
                    }
                    "registerMyInterface" -> {
                        ownTunInterfaceName = args?.firstOrNull() as? String ?: ""
                        recordDiagnostic(this, "tun.interface.registered", ownTunInterfaceName)
                        null
                    }
                    "clearDNSCache", "startNeighborMonitor", "closeNeighborMonitor" -> null
                    "usePlatformAutoDetectInterfaceControl" -> true
                    "autoDetectInterfaceControl" -> {
                        val fd = (args?.firstOrNull() as? Number)?.toInt()
                            ?: throw IllegalArgumentException("Missing outbound socket descriptor")
                        if (!protect(fd)) throw IllegalStateException("Unable to protect sing-box outbound socket")
                        null
                    }
                    "findConnectionOwner" -> findConnectionOwner(args)
                    "openTun" -> {
                        val options = args?.firstOrNull() as? TunOptions
                            ?: throw IllegalArgumentException("Missing sing-box TUN options")
                        openTun(options)
                    }
                    else -> defaultValue(method)
                }
            }
        )
        return proxy as PlatformInterface
    }

    /**
     * libbox 1.14.7 exposes the callback-based LocalDNSTransport API.
     * raw=false asks sing-box for A/AAAA lookups; Network.getAllByName binds those
     * lookups to the selected physical network and avoids routing bootstrap DNS
     * back into this VPN's own TUN.
     */
    private fun createLocalDnsTransport(): Any {
        val transportClass = Class.forName("io.nekohasekai.libbox.LocalDNSTransport")
        return Proxy.newProxyInstance(
            transportClass.classLoader,
            arrayOf(transportClass),
            InvocationHandler { proxyObject, method, args ->
                when (method.name) {
                    "raw" -> false
                    "lookup" -> {
                        lookupLocalDns(args)
                        null
                    }
                    "toString" -> "FCL Android physical-network DNS transport"
                    "hashCode" -> System.identityHashCode(proxyObject)
                    "equals" -> proxyObject === args?.firstOrNull()
                    "exchange" -> throw UnsupportedOperationException(
                        "Raw DNS exchange is disabled for libbox 1.14.7 compatibility"
                    )
                    else -> defaultValue(method)
                }
            }
        )
    }

    private fun lookupLocalDns(args: Array<out Any?>?) {
        val exchangeContext = args?.getOrNull(0)
            ?: throw IllegalArgumentException("Missing libbox DNS exchange context")
        val networkType = args.getOrNull(1) as? String
            ?: throw IllegalArgumentException("Missing DNS network type")
        val domain = args.getOrNull(2) as? String
            ?: throw IllegalArgumentException("Missing DNS domain")
        val network = defaultAndroidNetwork
            ?: throw IllegalStateException("No physical underlay network is available for bootstrap DNS")

        try {
            val addresses = network.getAllByName(domain)
            val matchingAddresses = addresses.filter { address ->
                when (networkType) {
                    "ip4" -> address !is Inet6Address
                    "ip6" -> address is Inet6Address
                    else -> true
                }
            }
            // A valid empty family-specific answer is not a DNS failure.
            val answer = matchingAddresses.joinToString("\n") { address ->
                val host = address.hostAddress.substringBefore('%')
                if (address is Inet6Address) "[$host]:0" else "$host:0"
            }
            invokeDnsExchangeContext(exchangeContext, "success", answer)
            val underlayName = getSystemService(ConnectivityManager::class.java)
                ?.getLinkProperties(network)?.interfaceName ?: "unknown"
            val resolved = matchingAddresses.joinToString(",") {
                it.hostAddress.substringBefore('%')
            }
            recordDiagnostic(this, "localdns.lookup.done",
                "domain=$domain underlay=$underlayName network=$networkType answers=${matchingAddresses.size} resolved=$resolved")
        } catch (error: UnknownHostException) {
            invokeDnsExchangeContext(exchangeContext, "errorCode", 3)
            recordDiagnostic(this, "localdns.lookup.nxdomain", "domain=$domain network=$networkType")
        } catch (error: Throwable) {
            invokeDnsExchangeContext(exchangeContext, "errorCode", 2)
            recordDiagnostic(this, "localdns.lookup.failed",
                "domain=$domain network=$networkType error=${error.javaClass.simpleName}")
        }
    }

    private fun invokeDnsExchangeContext(context: Any, methodName: String, value: Any) {
        val callback = context.javaClass.methods.firstOrNull {
            it.name == methodName && it.parameterTypes.size == 1
        } ?: throw IllegalStateException("libbox ExchangeContext.$methodName is unavailable")
        callback.invoke(context, value)
    }

    private fun isPhysicalNetwork(network: Network): Boolean {
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return false
        val capabilities = connectivity.getNetworkCapabilities(network) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            && !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }

    /**
     * Resolve the UID behind a socket using Android's supported VPN API.
     * Returning null here is unsafe: libbox expects a ConnectionOwner or an error.
     */
    private fun findConnectionOwner(args: Array<out Any?>?): ConnectionOwner {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            val protocol = (args?.getOrNull(0) as? Number)?.toInt()
                ?: throw IllegalArgumentException("Missing IP protocol")
            val sourceAddress = args.getOrNull(1) as? String
                ?: throw IllegalArgumentException("Missing source address")
            val sourcePort = (args.getOrNull(2) as? Number)?.toInt()
                ?: throw IllegalArgumentException("Missing source port")
            val destinationAddress = args.getOrNull(3) as? String
                ?: throw IllegalArgumentException("Missing destination address")
            val destinationPort = (args.getOrNull(4) as? Number)?.toInt()
                ?: throw IllegalArgumentException("Missing destination port")
            return Libbox.findConnectionOwner(
                protocol, sourceAddress, sourcePort, destinationAddress, destinationPort
            ) ?: throw IllegalStateException("libbox could not identify the socket owner")
        }
        val values = args ?: throw IllegalArgumentException("Missing connection owner arguments")
        if (values.size < 5) throw IllegalArgumentException("Incomplete connection owner arguments")
        val protocol = (values[0] as? Number)?.toInt() ?: throw IllegalArgumentException("Missing IP protocol")
        val sourceAddress = values[1] as? String ?: throw IllegalArgumentException("Missing source address")
        val sourcePort = (values[2] as? Number)?.toInt() ?: throw IllegalArgumentException("Missing source port")
        val destinationAddress = values[3] as? String ?: throw IllegalArgumentException("Missing destination address")
        val destinationPort = (values[4] as? Number)?.toInt() ?: throw IllegalArgumentException("Missing destination port")

        val connectivity = getSystemService(ConnectivityManager::class.java)
            ?: throw IllegalStateException("ConnectivityManager is unavailable")
        val uid = connectivity.getConnectionOwnerUid(
            protocol,
            InetSocketAddress(InetAddress.getByName(sourceAddress), sourcePort),
            InetSocketAddress(InetAddress.getByName(destinationAddress), destinationPort)
        )
        if (uid == Process.INVALID_UID) {
            recordDiagnostic(this, "connectionOwner.notFound", "protocol=$protocol")
            throw IllegalStateException("Android could not identify the socket owner")
        }

        val packages = packageManager.getPackagesForUid(uid)?.toList() ?: emptyList()
        val owner = ConnectionOwner().apply {
            userId = uid
            userName = packages.firstOrNull() ?: ""
            setAndroidPackageNames(StringArray(packages))
        }
        recordDiagnostic(this, "connectionOwner.resolved", "protocol=$protocol uid=$uid packages=${packages.size}")
        return owner
    }

    /**
     * Enumerate the physical Android networks for sing-box. The TUN interface itself
     * must not be returned, otherwise auto-detect can select the VPN as its own uplink.
     */
    private fun getNetworkInterfaces(): NetworkInterfaceIterator {
        val connectivity = getSystemService(ConnectivityManager::class.java)
            ?: throw IllegalStateException("ConnectivityManager is unavailable")
        val androidInterfaces = Collections.list(AndroidNetworkInterface.getNetworkInterfaces())
        val result = ArrayList<LibboxNetworkInterface>()

        for (network in connectivity.allNetworks) {
            val linkProperties = connectivity.getLinkProperties(network) ?: continue
            val capabilities = connectivity.getNetworkCapabilities(network) ?: continue
            val interfaceName = linkProperties.interfaceName ?: continue
            if (interfaceName.isBlank() || interfaceName == ownTunInterfaceName || interfaceName.startsWith("tun")) continue

            val androidInterface = androidInterfaces.firstOrNull { it.name == interfaceName } ?: continue
            val item = LibboxNetworkInterface().apply {
                name = interfaceName
                index = androidInterface.index
                mtu = runCatching { androidInterface.mtu }.getOrDefault(0)
                addresses = StringArray(androidInterface.interfaceAddresses.map {
                    "${it.address.hostAddress.substringBefore('%')}/${it.networkPrefixLength}"
                })
                dnsServer = StringArray(linkProperties.dnsServers.mapNotNull { it.hostAddress })
                gateway = StringArray(linkProperties.routes
                    .filter { it.destination.prefixLength == 0 }
                    .mapNotNull { it.gateway }
                    .filterNot { it.isAnyLocalAddress }
                    .mapNotNull { it.hostAddress })
                type = when {
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> Libbox.InterfaceTypeWIFI
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> Libbox.InterfaceTypeCellular
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> Libbox.InterfaceTypeEthernet
                    else -> Libbox.InterfaceTypeOther
                }
                var interfaceFlags = 0
                if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    interfaceFlags = interfaceFlags or OsConstants.IFF_UP or OsConstants.IFF_RUNNING
                }
                if (androidInterface.isLoopback) interfaceFlags = interfaceFlags or OsConstants.IFF_LOOPBACK
                if (androidInterface.isPointToPoint) interfaceFlags = interfaceFlags or OsConstants.IFF_POINTOPOINT
                if (androidInterface.supportsMulticast()) interfaceFlags = interfaceFlags or OsConstants.IFF_MULTICAST
                flags = interfaceFlags
                metered = !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            }
            result.add(item)
        }

        recordDiagnostic(this, "interfaces.enumerated", "count=${result.size} names=${result.joinToString(",") { it.name }}")
        return InterfaceArray(result.iterator())
    }

    private fun startDefaultInterfaceMonitor(listener: InterfaceUpdateListener) {
        val connectivity = getSystemService(ConnectivityManager::class.java)
            ?: throw IllegalStateException("ConnectivityManager is unavailable")
        closeDefaultInterfaceMonitor(monitoredInterfaceListener)
        monitoredInterfaceListener = listener
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (!isPhysicalNetwork(network)) {
                    recordDiagnostic(this@ChatGPTProxyService, "network.monitor.ignored",
                        "reason=vpn_or_non_internet_network")
                    return
                }
                defaultAndroidNetwork = network
                notifyDefaultInterface(network, listener)
            }

            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                if (isPhysicalNetwork(network)) {
                    defaultAndroidNetwork = network
                    notifyDefaultInterface(network, listener)
                }
            }

            override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) {
                if (isPhysicalNetwork(network)) {
                    defaultAndroidNetwork = network
                    notifyDefaultInterface(network, listener)
                }
            }

            override fun onLost(network: Network) {
                if (defaultAndroidNetwork == network) {
                    defaultAndroidNetwork = null
                    recordDiagnostic(this@ChatGPTProxyService, "network.underlay.lost")
                    listener.updateDefaultInterface("", -1, false, false)
                }
            }
        }
        interfaceMonitorCallback = callback
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED)
            .build()
        val callbackHandler = Handler(Looper.getMainLooper())
        when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
                // Android 12+: unlike registerDefaultNetworkCallback, this selects
                // the best matching non-VPN underlay when a VPN is already active.
                connectivity.registerBestMatchingNetworkCallback(request, callback, callbackHandler)
            }
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> {
                // Android 9-11: registerDefaultNetworkCallback may report the VPN itself.
                connectivity.requestNetwork(request, callback, callbackHandler)
            }
            else -> connectivity.registerDefaultNetworkCallback(callback, callbackHandler)
        }
        connectivity.activeNetwork?.takeIf { isPhysicalNetwork(it) }?.let {
            defaultAndroidNetwork = it
            notifyDefaultInterface(it, listener)
        }
        recordDiagnostic(this, "network.monitor.started",
            "strategy=" + when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> "best_matching"
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> "request_network"
                else -> "default_callback"
            })
    }

    private fun closeDefaultInterfaceMonitor(listener: InterfaceUpdateListener?) {
        val connectivity = getSystemService(ConnectivityManager::class.java)
            ?: return
        if (listener != null && monitoredInterfaceListener !== listener) return
        val callback = interfaceMonitorCallback
        if (callback != null) runCatching { connectivity.unregisterNetworkCallback(callback) }
        interfaceMonitorCallback = null
        monitoredInterfaceListener = null
        defaultAndroidNetwork = null
        recordDiagnostic(this, "network.monitor.stopped")
    }

    private fun notifyDefaultInterface(network: Network, listener: InterfaceUpdateListener) {
        if (!isPhysicalNetwork(network)) return
        defaultAndroidNetwork = network
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return
        val properties = connectivity.getLinkProperties(network) ?: return
        val name = properties.interfaceName ?: return
        if (name == ownTunInterfaceName) return
        val index = runCatching { AndroidNetworkInterface.getByName(name)?.index ?: -1 }.getOrDefault(-1)
        if (index < 0) {
            recordDiagnostic(this, "network.monitor.interfaceMissing", "name=$name")
            return
        }
        val capabilities = connectivity.getNetworkCapabilities(network)
        val metered = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true
        listener.updateDefaultInterface(name, index, metered, false)
        recordDiagnostic(this, "network.default.updated", "name=$name index=$index metered=$metered")
    }

    private class InterfaceArray(
        private val iterator: Iterator<LibboxNetworkInterface>
    ) : NetworkInterfaceIterator {
        override fun hasNext(): Boolean = iterator.hasNext()
        override fun next(): LibboxNetworkInterface = iterator.next()
    }

    private class StringArray(
        private val values: List<String>
    ) : StringIterator {
        private var index = 0
        override fun len(): Int = values.size
        override fun hasNext(): Boolean = index < values.size
        override fun next(): String = values[index++]
    }

    private fun openTun(options: TunOptions): Int {
        if (VpnService.prepare(this) != null) {
            throw IllegalStateException("Android VPN permission has not been granted")
        }

        val builder = Builder()
            .setSession("FCL ChatGPT Global VPN")
            .setMtu(options.mtu)

        // Preserve the underlying network's metered policy instead of advertising
        // cellular-backed VPN traffic as unmetered.

        var ipv4Count = 0
        var ipv6Count = 0
        val ipv4Addresses = options.inet4Address
        while (ipv4Addresses.hasNext()) {
            val address = ipv4Addresses.next()
            builder.addAddress(address.address(), address.prefix())
            ipv4Count++
        }
        val ipv6Addresses = options.inet6Address
        while (ipv6Addresses.hasNext()) {
            val address = ipv6Addresses.next()
            builder.addAddress(address.address(), address.prefix())
            ipv6Count++
        }

        if (options.autoRoute) {
            // libbox 1.14.7 exposes Go iterators, not Kotlin Iterable collections.
            // An empty DNS iterator is valid when DNS mode is disabled.
            val dnsServers = options.dnsServerAddress
            while (dnsServers.hasNext()) {
                builder.addDnsServer(dnsServers.next())
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                var ipv4RouteCount = 0
                val ipv4Routes = options.inet4RouteAddress
                while (ipv4Routes.hasNext()) {
                    val address = ipv4Routes.next()
                    builder.addRoute(IpPrefix(InetAddress.getByName(address.address()), address.prefix()))
                    ipv4RouteCount++
                }
                if (ipv4RouteCount == 0 && ipv4Count > 0) builder.addRoute("0.0.0.0", 0)

                var ipv6RouteCount = 0
                val ipv6Routes = options.inet6RouteAddress
                while (ipv6Routes.hasNext()) {
                    val address = ipv6Routes.next()
                    builder.addRoute(IpPrefix(InetAddress.getByName(address.address()), address.prefix()))
                    ipv6RouteCount++
                }
                if (ipv6RouteCount == 0 && ipv6Count > 0) builder.addRoute("::", 0)

                val ipv4Excludes = options.inet4RouteExcludeAddress
                while (ipv4Excludes.hasNext()) {
                    val address = ipv4Excludes.next()
                    builder.excludeRoute(IpPrefix(InetAddress.getByName(address.address()), address.prefix()))
                }
                val ipv6Excludes = options.inet6RouteExcludeAddress
                while (ipv6Excludes.hasNext()) {
                    val address = ipv6Excludes.next()
                    builder.excludeRoute(IpPrefix(InetAddress.getByName(address.address()), address.prefix()))
                }
            } else {
                var ipv4RouteCount = 0
                val ipv4Ranges = options.inet4RouteRange
                while (ipv4Ranges.hasNext()) {
                    val address = ipv4Ranges.next()
                    builder.addRoute(address.address(), address.prefix())
                    ipv4RouteCount++
                }
                if (ipv4RouteCount == 0 && ipv4Count > 0) builder.addRoute("0.0.0.0", 0)

                var ipv6RouteCount = 0
                val ipv6Ranges = options.inet6RouteRange
                while (ipv6Ranges.hasNext()) {
                    val address = ipv6Ranges.next()
                    builder.addRoute(address.address(), address.prefix())
                    ipv6RouteCount++
                }
                if (ipv6RouteCount == 0 && ipv6Count > 0) builder.addRoute("::", 0)
            }

            val includedPackages = options.includePackage
            while (includedPackages.hasNext()) {
                val packageName = includedPackages.next()
                try {
                    builder.addAllowedApplication(packageName)
                } catch (e: NameNotFoundException) {
                    recordDiagnostic(this, "tun.package.include.missing", packageName)
                }
            }
            val excludedPackages = options.excludePackage
            while (excludedPackages.hasNext()) {
                val packageName = excludedPackages.next()
                try {
                    builder.addDisallowedApplication(packageName)
                } catch (e: NameNotFoundException) {
                    recordDiagnostic(this, "tun.package.exclude.missing", packageName)
                }
            }
        }

        if (options.isHTTPProxyEnabled() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val bypassDomains = ArrayList<String>()
            val bypassIterator = options.httpProxyBypassDomain
            while (bypassIterator.hasNext()) bypassDomains.add(bypassIterator.next())
            builder.setHttpProxy(
                ProxyInfo.buildDirectProxy(
                    options.httpProxyServer,
                    options.httpProxyServerPort,
                    bypassDomains
                )
            )
        }

        recordDiagnostic(this, "tun.establish.begin",
            "mtu=" + options.mtu + " ipv4=" + ipv4Count + " ipv6=" + ipv6Count
                    + " autoRoute=" + options.autoRoute)
        val descriptor = builder.establish()
        recordDiagnostic(this, "tun.establish.returned", "descriptorPresent=" + (descriptor != null))
        descriptor ?: throw IllegalStateException("Android refused to establish the VPN TUN interface")
        val previous = vpnInterface
        vpnInterface = descriptor
        runCatching { previous?.close() }
        recordDiagnostic(this, "tun.established",
            "mtu=" + options.mtu + " ipv4=" + ipv4Count + " ipv6=" + ipv6Count + " autoRoute=" + options.autoRoute)
        return descriptor.fd
    }

    private fun defaultValue(method: Method): Any? {
        val value = when (method.returnType) {
            java.lang.Boolean.TYPE -> false
            java.lang.Integer.TYPE -> 0
            java.lang.Long.TYPE -> 0L
            java.lang.Float.TYPE -> 0f
            java.lang.Double.TYPE -> 0.0
            java.lang.Void.TYPE -> null
            else -> null
        }
        if (value == null && method.returnType != java.lang.Void.TYPE
            && loggedPlatformFallbacks.add(method.name)) {
            recordDiagnostic(this, "platformInterface.nullFallback",
                "method=${method.name} return=${method.returnType.name}")
        }
        return value
    }

    private fun stopCore() {
        recordDiagnostic(this, "singbox.stop.begin")
        synchronized(lock) {
            proxyCoreRunning = false
            val server = commandServer
            commandServer = null
            if (server != null) {
                try {
                    server.closeService()
                } catch (e: Exception) {
                    Log.w(TAG, "Unable to stop sing-box service cleanly", e)
                }
                try {
                    server.close()
                } catch (e: Exception) {
                    Log.w(TAG, "Unable to close sing-box command server cleanly", e)
                }
            }
        }
        closeTunInterface()
        recordDiagnostic(this, "singbox.stop.done")
    }

    private fun closeTunInterface() {
        val descriptor = vpnInterface
        vpnInterface = null
        val result = runCatching { descriptor?.close() }
        if (result.isFailure) {
            recordDiagnostic(this, "tun.close.failed", result.exceptionOrNull()!!)
        } else {
            recordDiagnostic(this, "tun.close.done", "descriptorPresent=${descriptor != null}")
        }
    }

    private fun isCurrentRequest(requestId: Long): Boolean = latestRequestId == requestId

    private fun setStateForRequest(requestId: Long, state: String, error: String) {
        synchronized(stateLock) {
            if (latestRequestId != requestId) return
            setStateLocked(state, error, requestId)
        }
    }

    private fun setState(state: String, error: String) {
        synchronized(stateLock) {
            setStateLocked(state, error, latestRequestId)
        }
    }

    private fun setStateLocked(state: String, error: String, requestId: Long) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putLong(KEY_REQUEST_ID, requestId)
            .putString(KEY_STATE, state)
            .putString(KEY_ERROR, error)
            .commit()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "ChatGPT global VPN", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    private fun buildNotification(): Notification {
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(getString(com.tungsten.fcl.R.string.chatgpt_node_title))
            .setContentText("ChatGPT global VPN is running")
            .setOngoing(true)
            .build()
    }

    override fun onRevoke() {
        recordDiagnostic(this, "vpn.permission.revoked")
        val requestId = synchronized(stateLock) {
            latestRequestId += 1L
            setStateLocked(STATE_DISCONNECTING, "VPN permission revoked", latestRequestId)
            latestRequestId
        }
        configureExecutor.execute {
            try {
                stopCore()
            } catch (error: Throwable) {
                Log.e(TAG, "Error while releasing revoked VPN", error)
                recordDiagnostic(this, "vpn.permission.release.failed", error)
            } finally {
                closeTunInterface()
                setStateForRequest(requestId, STATE_DISCONNECTED, "VPN permission revoked")
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
    }

    override fun onDestroy() {
        recordDiagnostic(this, "service.onDestroy")
        val shutdownRequestId = synchronized(stateLock) {
            latestRequestId += 1L
            setStateLocked(STATE_DISCONNECTING, "", latestRequestId)
            latestRequestId
        }
        configureExecutor.shutdownNow()
        try {
            stopCore()
        } catch (error: Throwable) {
            Log.e(TAG, "Error while stopping sing-box core", error)
            recordDiagnostic(this, "service.shutdown.core.failed", error)
        } finally {
            // Close the Android descriptor even if native command-server shutdown failed.
            closeTunInterface()
            setStateForRequest(shutdownRequestId, STATE_DISCONNECTED, "")
            serviceInstanceActive = false
            recordDiagnostic(this, "service.lifecycle.stopped")
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? {
        return if (intent?.action == SERVICE_INTERFACE) super.onBind(intent) else null
    }

    companion object {
        private const val DIAGNOSTIC_FILE_NAME = "chatgpt-node-diagnostics.log"
        private const val MAX_DIAGNOSTIC_BYTES = 512 * 1024L
        private const val KEEP_DIAGNOSTIC_BYTES = 256 * 1024
        private val diagnosticLock = Any()
        private val loggedPlatformFallbacks = Collections.synchronizedSet(mutableSetOf<String>())

        @JvmStatic
        fun recordDiagnostic(context: Context, stage: String, detail: String = "") {
            val app = context.applicationContext
            val line = "${System.currentTimeMillis()} [$stage] $detail\n"
            synchronized(diagnosticLock) {
                runCatching {
                    val file = File(app.filesDir, DIAGNOSTIC_FILE_NAME)
                    if (file.exists() && file.length() > MAX_DIAGNOSTIC_BYTES) {
                        val tail = file.readText(Charsets.UTF_8).takeLast(KEEP_DIAGNOSTIC_BYTES)
                        file.writeText(tail, Charsets.UTF_8)
                    }
                    file.appendText(line, Charsets.UTF_8)
                }.onFailure { Log.w(TAG, "Unable to persist diagnostics", it) }
            }
            Log.i(TAG, line.trimEnd())
        }

        @JvmStatic
        fun recordDiagnostic(context: Context, stage: String, error: Throwable) {
            val frames = error.stackTrace.take(12).joinToString(" <- ") {
                "${it.className}.${it.methodName}(${it.fileName}:${it.lineNumber})"
            }
            recordDiagnostic(context, stage, "${error.javaClass.name} $frames")
        }

        @JvmStatic
        fun readDiagnostics(context: Context): String {
            val file = File(context.applicationContext.filesDir, DIAGNOSTIC_FILE_NAME)
            return synchronized(diagnosticLock) {
                runCatching { if (file.isFile) file.readText(Charsets.UTF_8) else "No diagnostic log yet." }
                    .getOrElse { "Unable to read diagnostic log: ${it.javaClass.simpleName}" }
            }
        }

        @Volatile private var proxyCoreRunning = false
        @Volatile private var serviceInstanceActive = false

        @JvmStatic
        fun isProxyCoreRunning(): Boolean = proxyCoreRunning

        @JvmStatic
        fun isServiceActive(): Boolean = serviceInstanceActive

        const val ACTION_CONFIGURE = "com.tungsten.fcl.ai.CONFIGURE"
        const val ACTION_STOP = "com.tungsten.fcl.ai.STOP"
        const val EXTRA_CONFIG = "singbox_config"
        const val EXTRA_REQUEST_ID = "request_id"
        const val PREFS_NAME = "chatgpt_public_node"
        const val KEY_REQUEST_ID = "request_id"
        const val KEY_STATE = "state"
        const val KEY_ERROR = "error"
        const val KEY_LAST_REPORT = "last_report"
        const val STATE_CONNECTING = "connecting"
        const val STATE_CORE_READY = "core_ready"
        const val STATE_CONNECTED = "connected"
        const val STATE_ERROR = "error"
        const val STATE_DISCONNECTING = "disconnecting"
        const val STATE_DISCONNECTED = "disconnected"
        private const val TAG = "ChatGPTProxyService"
        private const val CHANNEL_ID = "fcl_chatgpt_proxy"
        private const val NOTIFICATION_ID = 4208
        @Volatile private var libboxReady = false
    }
}
