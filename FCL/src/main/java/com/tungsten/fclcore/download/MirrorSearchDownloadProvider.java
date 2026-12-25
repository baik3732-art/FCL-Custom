/* SYN 2IR region-aware official/MCIM fallback provider. */
package com.tungsten.fclcore.download;

import com.tungsten.fcl.util.RegionUtils;
import com.tungsten.fclcore.game.GameComponentType;
import com.tungsten.fclcore.util.io.NetworkUtils;

import java.net.URI;
import java.net.URL;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Prefer MCIM on detected mainland devices and official endpoints elsewhere.
 * Unsupported hosts remain official-only.
 */
public final class MirrorSearchDownloadProvider implements DownloadProvider {
    private final BMCLAPIDownloadProvider delegate =
            new BMCLAPIDownloadProvider("https://bmclapi2.bangbang93.com");
    private final boolean preferMirror;

    public MirrorSearchDownloadProvider() {
        this(RegionUtils.isChinaMainlandMachine());
    }

    MirrorSearchDownloadProvider(boolean preferMirror) {
        this.preferMirror = preferMirror;
    }

    @Override
    public List<URL> getVersionListURLs() {
        return delegate.getVersionListURLs();
    }

    @Override
    public List<URL> getAssetObjectCandidates(String assetObjectLocation) {
        return delegate.getAssetObjectCandidates(assetObjectLocation);
    }

    @Override
    public String injectURL(String baseURL) {
        List<URL> candidates = injectURLWithCandidates(baseURL);
        return candidates.isEmpty() ? baseURL : candidates.get(0).toString();
    }

    @Override
    public List<URL> injectURLWithCandidates(String baseURL) {
        try {
            URI uri = URI.create(baseURL);
            String host = uri.getHost();
            if (host == null) {
                return Collections.emptyList();
            }
            host = host.toLowerCase(Locale.ROOT);
            String prefix;
            switch (host) {
                case "api.modrinth.com":
                    prefix = "/modrinth";
                    break;
                case "api.curseforge.com":
                    prefix = "/curseforge";
                    break;
                case "cdn.modrinth.com":
                case "edge.forgecdn.net":
                case "mediafilez.forgecdn.net":
                    prefix = "";
                    break;
                default:
                    return Collections.singletonList(NetworkUtils.toURL(baseURL));
            }
            StringBuilder mirror = new StringBuilder("https://mod.mcimirror.top")
                    .append(prefix)
                    .append(uri.getRawPath() == null ? "" : uri.getRawPath());
            if (uri.getRawQuery() != null) {
                mirror.append('?').append(uri.getRawQuery());
            }
            if (uri.getRawFragment() != null) {
                mirror.append('#').append(uri.getRawFragment());
            }
            URL officialUrl = NetworkUtils.toURL(baseURL);
            URL mirrorUrl = NetworkUtils.toURL(mirror.toString());
            return preferMirror
                    ? java.util.Arrays.asList(mirrorUrl, officialUrl)
                    : java.util.Arrays.asList(officialUrl, mirrorUrl);
        } catch (IllegalArgumentException e) {
            return Collections.singletonList(NetworkUtils.toURL(baseURL));
        }
    }

    @Override
    public ComponentVersionList<?> getVersionList(GameComponentType componentType) {
        return delegate.getVersionList(componentType);
    }

    @Override
    public int getConcurrency() {
        return delegate.getConcurrency();
    }
}
