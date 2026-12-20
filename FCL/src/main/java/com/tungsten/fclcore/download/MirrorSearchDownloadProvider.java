/*
 * SYN 2IR experimental mirror-only search provider.
 * This provider deliberately does not fall back to official API hosts.
 */
package com.tungsten.fclcore.download;

import com.tungsten.fclcore.game.GameComponentType;
import com.tungsten.fclcore.util.io.NetworkUtils;

import java.net.URI;
import java.net.URL;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Restricts Modrinth and CurseForge search requests to the configured MCIM mirror.
 * Unknown hosts produce no candidates so an experimental mirror search can never
 * silently become an official-source search.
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
                    prefix = "";
                    break;
                default:
                    return Collections.emptyList();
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
            return Collections.singletonList(NetworkUtils.toURL(mirror.toString()));
        } catch (IllegalArgumentException e) {
            return Collections.emptyList();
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
