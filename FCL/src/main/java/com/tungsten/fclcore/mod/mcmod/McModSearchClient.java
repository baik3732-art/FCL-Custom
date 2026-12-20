/*
 * Hello Minecraft! Launcher
 * Copyright (C) 2021  huangyuhui <huanghongxun2008@126.com> and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */
package com.tungsten.fclcore.mod.mcmod;

import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.mod.curse.CurseForgeRemoteModRepository;
import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;
import com.tungsten.fclcore.util.io.HttpRequest;

import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.select.Elements;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * Read-only search adapter for the public MC百科 search page.
 *
 * MC百科 is an encyclopedia, not a file host. Results deliberately contain
 * project-page links only; this class never invents download URLs.
 */
public final class McModSearchClient {
    private static final String SEARCH_URL = "https://search.mcmod.cn/s?key=";
    private static final String USER_AGENT =
            "SYN-Launcher/1.0 (MCMod search; https://github.com/baik3732-art/FCL-Custom)";
    private static final Pattern ALLOWED_PATH =
            Pattern.compile("^/(?:class|modpack)/[0-9]+\\.html$");

    private McModSearchClient() {
    }

    public static List<Result> search(String keyword) throws IOException {
        if (keyword == null || keyword.trim().isEmpty()) {
            return Collections.emptyList();
        }
        String encoded = URLEncoder.encode(keyword.trim(), StandardCharsets.UTF_8.name());
        String html = HttpRequest.GET(SEARCH_URL + encoded)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(6000)
                .retry(1)
                .getString();
        return parseResults(html);
    }

    /**
     * Resolve an author-linked install source in priority order: Modrinth, then CurseForge.
     * The MC百科 page is fetched once; only links explicitly published on that page are used.
     */
    public static RemoteMod resolveLinkedProject(String pageUrl, DownloadProvider downloadProvider,
                                                  String gameVersion) throws IOException {
        String normalizedPageUrl = normalizeProjectUrl(pageUrl);
        if (normalizedPageUrl == null) {
            throw new IOException("Invalid MC百科 project URL");
        }
        String html = HttpRequest.GET(normalizedPageUrl)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(6000)
                .retry(0)
                .getString();
        IOException sourceFailure = null;
        String modrinthId = findLinkedModrinthProjectId(html);
        if (modrinthId != null) {
            try {
                RemoteMod project = ModrinthRemoteModRepository.MODS.getModById(modrinthId);
                if (project != null && project.getData() != null) {
                    return project;
                }
            } catch (IOException e) {
                sourceFailure = e;
            }
        }
        String curseForgeSlug = findLinkedCurseForgeProjectSlug(html);
        if (curseForgeSlug != null) {
            try {
                RemoteModRepository.SearchResult result = CurseForgeRemoteModRepository.MODS.search(
                        downloadProvider, gameVersion == null ? "" : gameVersion, null, 0, 20,
                        curseForgeSlug, RemoteModRepository.SortType.POPULARITY, RemoteModRepository.SortOrder.DESC);
                RemoteMod matched = result.getResults()
                        .filter(project -> project != null && project.getData() != null
                                && curseForgeSlug.equalsIgnoreCase(project.getSlug()))
                        .findFirst().orElse(null);
                if (matched != null) {
                    // Keep the provider-aware search result. A second direct getModById call
                    // would bypass the configured mirror candidate path.
                    return matched;
                }
            } catch (IOException e) {
                if (sourceFailure == null) sourceFailure = e;
                else sourceFailure.addSuppressed(e);
            }
        }
        if (sourceFailure != null) {
            throw sourceFailure;
        }
        return null;
    }

    /**
     * Resolve a project through a Modrinth link explicitly listed on its MC百科 page.
     * This is a source-discovery bridge, not a guessed title/slug match: only a validated
     * modrinth.com/mod/<slug> link on the encyclopedia page is accepted.
     */
    public static RemoteMod resolveLinkedModrinthProject(String pageUrl) throws IOException {
        String normalizedPageUrl = normalizeProjectUrl(pageUrl);
        if (normalizedPageUrl == null) {
            throw new IOException("Invalid MC百科 project URL");
        }
        String html = HttpRequest.GET(normalizedPageUrl)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(6000)
                .retry(0)
                .getString();
        String projectId = findLinkedModrinthProjectId(html);
        if (projectId == null) {
            return null;
        }
        RemoteMod project = ModrinthRemoteModRepository.MODS.getModById(projectId);
        return project == null || project.getData() == null ? null : project;
    }

    /**
     * Resolve a CurseForge project only when the MC百科 page explicitly links to it.
     * The existing configured download provider (including its mirror policy) is reused;
     * this does not guess a CurseForge project from a translated title.
     */
    public static RemoteMod resolveLinkedCurseForgeProject(String pageUrl,
                                                            DownloadProvider downloadProvider,
                                                            String gameVersion) throws IOException {
        String normalizedPageUrl = normalizeProjectUrl(pageUrl);
        if (normalizedPageUrl == null) {
            throw new IOException("Invalid MC百科 project URL");
        }
        String html = HttpRequest.GET(normalizedPageUrl)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(6000)
                .retry(0)
                .getString();
        String projectSlug = findLinkedCurseForgeProjectSlug(html);
        if (projectSlug == null) {
            return null;
        }
        RemoteModRepository.SearchResult result = CurseForgeRemoteModRepository.MODS.search(
                downloadProvider, gameVersion == null ? "" : gameVersion, null, 0, 20,
                projectSlug, RemoteModRepository.SortType.POPULARITY, RemoteModRepository.SortOrder.DESC);
        RemoteMod matched = result.getResults()
                .filter(project -> project != null && project.getData() != null
                        && projectSlug.equalsIgnoreCase(project.getSlug()))
                .findFirst().orElse(null);
        return matched == null ? null : CurseForgeRemoteModRepository.MODS.getModById(matched.getModID());
    }

    static String findLinkedCurseForgeProjectSlug(String html) {
        if (html == null || html.isEmpty()) {
            return null;
        }
        Document document = Jsoup.parse(html);
        for (Element link : document.select("a[href]")) {
            String href = link.attr("href").trim();
            try {
                java.net.URI uri = java.net.URI.create(href.startsWith("//") ? "https:" + href : href);
                String host = uri.getHost();
                if (host == null || !(host.equalsIgnoreCase("curseforge.com")
                        || host.equalsIgnoreCase("www.curseforge.com"))) {
                    continue;
                }
                String[] segments = uri.getPath().split("/");
                if (segments.length == 4 && "minecraft".equals(segments[1])
                        && "mc-mods".equals(segments[2])
                        && segments[3].matches("[A-Za-z0-9-]{2,128}")) {
                    return segments[3];
                }
            } catch (IllegalArgumentException ignored) {
                // Ignore malformed or relative non-platform links.
            }
        }
        return null;
    }

    static String findLinkedModrinthProjectId(String html) {
        if (html == null || html.isEmpty()) {
            return null;
        }
        Document document = Jsoup.parse(html);
        for (Element link : document.select("a[href]")) {
            String href = link.attr("href").trim();
            try {
                java.net.URI uri = java.net.URI.create(href.startsWith("//") ? "https:" + href : href);
                String host = uri.getHost();
                if (host == null || !(host.equalsIgnoreCase("modrinth.com")
                        || host.equalsIgnoreCase("www.modrinth.com"))) {
                    continue;
                }
                String[] segments = uri.getPath().split("/");
                if (segments.length == 3 && "mod".equals(segments[1])
                        && segments[2].matches("[A-Za-z0-9_-]{2,128}")) {
                    return segments[2];
                }
            } catch (IllegalArgumentException ignored) {
                // Ignore malformed or relative non-platform links.
            }
        }
        return null;
    }

    public static Page searchFallback(String keyword, int pageOffset, int pageSize,
                                      boolean enabled, boolean allCategories) throws IOException {
        if (!enabled || !allCategories || keyword == null || keyword.trim().isEmpty()
                || pageOffset < 0 || pageSize <= 0) {
            return null;
        }
        List<Result> all = search(keyword);
        int start = Math.min(pageOffset * pageSize, all.size());
        int end = Math.min(start + pageSize, all.size());
        if (start >= end) {
            return null;
        }
        List<RemoteMod> mods = all.subList(start, end).stream()
                .map(Result::toRemoteMod).collect(Collectors.toList());
        return new Page(mods, (int) Math.ceil((double) all.size() / pageSize));
    }

    public record Page(List<RemoteMod> results, int totalPages) {
    }

    static List<Result> parseResults(String html) {
        if (html == null || html.isEmpty()) {
            return Collections.emptyList();
        }
        Document document = Jsoup.parse(html);
        Element list = document.selectFirst("div.search-result-list");
        if (list == null) {
            return Collections.emptyList();
        }

        List<Result> results = new ArrayList<>();
        for (Element item : list.select("div.result-item")) {
            Element link = item.selectFirst("span.info a[href]");
            Element title = item.selectFirst("div.head");
            if (link == null || title == null) {
                continue;
            }

            String pageUrl = normalizeProjectUrl(link.attr("href"));
            if (pageUrl == null) {
                continue;
            }

            String name = title.text().trim();
            if (name.isEmpty()) {
                continue;
            }
            Element description = item.selectFirst("div.body");
            Elements values = item.select("span.info span.value");
            String snapshot = values.size() > 1 ? values.get(1).text().trim() : "";
            results.add(new Result(pageUrl, name,
                    description == null ? "" : description.text().trim(), snapshot));
        }
        return Collections.unmodifiableList(results);
    }

    static String normalizeProjectUrl(String href) {
        if (href == null || href.trim().isEmpty()) {
            return null;
        }
        String candidate = href.trim();
        if (candidate.startsWith("//")) {
            candidate = "https:" + candidate;
        } else if (candidate.startsWith("/")) {
            candidate = "https://www.mcmod.cn" + candidate;
        }
        try {
            java.net.URI uri = java.net.URI.create(candidate);
            String host = uri.getHost();
            if (host == null || !(host.equalsIgnoreCase("mcmod.cn")
                    || host.equalsIgnoreCase("www.mcmod.cn")
                    || host.equalsIgnoreCase("search.mcmod.cn")
                    || host.equalsIgnoreCase("center.mcmod.cn"))) {
                return null;
            }
            String path = uri.getPath();
            if (path == null || !ALLOWED_PATH.matcher(path).matches()) {
                return null;
            }
            return "https://www.mcmod.cn" + path;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    public record Result(String pageUrl, String title, String description, String snapshotTime)
            implements RemoteMod.IMod {
        public RemoteMod toRemoteMod() {
            String id = pageUrl.substring(pageUrl.lastIndexOf('/') + 1)
                    .replace(".html", "");
            return new RemoteMod("mcmod-" + id, "", title, description,
                    Collections.emptyList(), pageUrl, "", this, 0, "mcmod-" + id);
        }

        @Override
        public List<RemoteMod> loadDependencies(RemoteModRepository repository) {
            return Collections.emptyList();
        }

        @Override
        public Stream<RemoteMod.Version> loadVersions(RemoteModRepository repository) {
            // MC百科 indexes project information; it does not provide authorized mod files.
            return Stream.empty();
        }

        @Override
        public List<RemoteMod.Screenshot> loadScreenshots(RemoteModRepository repository) {
            return Collections.emptyList();
        }
    }
}
