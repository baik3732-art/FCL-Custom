/* SYN 2IR official-first, MCIM mirror fallback provider. */
package com.tungsten.fclcore.download;

import com.tungsten.fclcore.game.GameComponentType;
import com.tungsten.fclcore.util.io.NetworkUtils;

import java.net.URI;
import java.net.URL;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Try official endpoints first, then matching MCIM mirror endpoints. Unsupported hosts remain official-only.
 */
public final class MirrorSearchDownloadProvider implements DownloadProvider {
    private final BMCLAPIDownloadProvider delegate =
            new BMCLAPIDownloadProvider("https://bmclapi2.bangbang93.com");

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
            return java.util.Arrays.asList(NetworkUtils.toURL(baseURL), NetworkUtils.toURL(mirror.toString()));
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
