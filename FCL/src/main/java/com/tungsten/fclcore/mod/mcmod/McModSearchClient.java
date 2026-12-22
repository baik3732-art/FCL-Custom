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
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.mod.ModLoaderType;
import com.tungsten.fclcore.mod.curse.CurseAddon;
import com.tungsten.fclcore.mod.curse.CurseForgeRemoteModRepository;
import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;
import com.tungsten.fclcore.util.io.HttpRequest;
import com.tungsten.fclcore.util.io.ResponseCodeException;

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
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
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
        long flowId = ResourceFlowDiagnostics.currentOrNewFlowId();
        long started = System.nanoTime();
        String encoded = URLEncoder.encode(keyword.trim(), StandardCharsets.UTF_8.name());
        HttpRequest request = HttpRequest.GET(SEARCH_URL + encoded)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(5000).retry(0);
        request.filter((requestUrl, responseCode) -> {
            System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] http_status flowId=" + flowId + " source=MC百科 status=" + responseCode);
            if (responseCode / 100 != 2) throw new ResponseCodeException(requestUrl, responseCode);
        });
        String html = request.getString();
        List<Result> results = parseResults(html);
        System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] search_complete flowId=" + flowId + " source=MC百科 parsed=" + results.size() + " htmlBytes=" + html.length() + " elapsed=" + ResourceFlowDiagnostics.elapsed(started));
        return results;
    }

    /**
     * Resolve a downloadable author-linked project, trying Modrinth before CurseForge.
     */
    public static RemoteMod resolveLinkedProject(String pageUrl, DownloadProvider downloadProvider,
                                                  String gameVersion, ModLoaderType loader) throws IOException {
        String normalizedPageUrl = normalizeProjectUrl(pageUrl);
        if (normalizedPageUrl == null) {
            throw new IOException("Invalid MC百科 project URL");
        }
        long flowId = ResourceFlowDiagnostics.currentOrNewFlowId();
        long started = System.nanoTime();
        String html = HttpRequest.GET(normalizedPageUrl)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html,application/xhtml+xml")
                .timeout(4000).retry(0).getString();
        IOException sourceFailure = null;
        String modrinthId = findLinkedModrinthProjectId(html);
        String curseForgeSlug = findLinkedCurseForgeProjectSlug(html);
        System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] mcmod_links flowId=" + flowId + " modrinthLinked=" + (modrinthId != null) + " curseForgeLinked=" + (curseForgeSlug != null));
        if (modrinthId != null) {
            try {
                RemoteMod project = ModrinthRemoteModRepository.MODS.getModById(modrinthId);
                if (hasInstallableVersion(project, downloadProvider, gameVersion, loader)) {
                    return project;
                }
            } catch (IOException e) {
                sourceFailure = e;
            }
        }
        if (curseForgeSlug != null) {
            try {
                RemoteModRepository.SearchResult result = CurseForgeRemoteModRepository.MODS.search(
                        downloadProvider, gameVersion == null ? "" : gameVersion, null, 0, 20,
                        curseForgeSlug, RemoteModRepository.SortType.POPULARITY, RemoteModRepository.SortOrder.DESC);
                RemoteMod matched = result.getResults()
                        .filter(project -> project != null && project.getData() != null
                                && curseForgeSlug.equalsIgnoreCase(project.getSlug()))
                        .findFirst().orElse(null);
                if (hasInstallableVersion(matched, downloadProvider, gameVersion, loader)) {
                    return matched;
                }
            } catch (IOException e) {
                if (sourceFailure == null) sourceFailure = e;
                else sourceFailure.addSuppressed(e);
            }
        }
        if (sourceFailure != null) {
            System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.WARNING, "[RESOURCE_API_DIAG] mcmod_project_resolution_failed flowId=" + flowId + " error=" + ResourceFlowDiagnostics.errorType(sourceFailure) + " elapsed=" + ResourceFlowDiagnostics.elapsed(started));
            throw sourceFailure;
        }
        System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] mcmod_project_resolution_empty flowId=" + flowId + " elapsed=" + ResourceFlowDiagnostics.elapsed(started));
        return null;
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

    /**
     * Experimental installable-only fallback. Resolve explicit author links in parallel,
     * but return only projects whose source API exposes a real file URL for the selected game.
     */
    public static Page searchInstallableFallback(String keyword, int pageOffset, int pageSize,
                                                   boolean enabled, boolean allCategories,
                                                   DownloadProvider downloadProvider, String gameVersion,
                                                   ModLoaderType loader) throws IOException {
        if (!enabled || !allCategories || keyword == null || keyword.trim().isEmpty()
                || pageOffset < 0 || pageSize <= 0) {
            return null;
        }
        long flowId = ResourceFlowDiagnostics.currentOrNewFlowId();
        long started = System.nanoTime();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8);
        List<Result> all = search(keyword);
        System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] installable_fallback_candidates flowId=" + flowId + " searchResults=" + all.size());
        int candidatePageSize = Math.min(pageSize, 8);
        int start = Math.min(pageOffset * candidatePageSize, all.size());
        int end = Math.min(start + candidatePageSize, all.size());
        if (start >= end) {
            return null;
        }
        List<CompletableFuture<RemoteMod>> candidates = new ArrayList<>();
        for (Result result : all.subList(start, end)) {
            candidates.add(CompletableFuture.supplyAsync(() -> {
                ResourceFlowDiagnostics.bindFlowId(flowId);
                try {
                    RemoteMod project = resolveLinkedProject(result.pageUrl(), downloadProvider, gameVersion, loader);
                    System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] installable_candidate flowId=" + flowId + " resolved=" + (project != null));
                    return project;
                } catch (IOException e) {
                    System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.WARNING, "[RESOURCE_API_DIAG] installable_candidate_failed flowId=" + flowId + " error=" + ResourceFlowDiagnostics.errorType(e));
                    return null;
                } finally { ResourceFlowDiagnostics.clearFlowId(); }
            }));
        }
        CompletableFuture<Void> allCandidates = CompletableFuture.allOf(
                candidates.toArray(new CompletableFuture<?>[0]));
        long remaining = deadline - System.nanoTime();
        try {
            if (remaining > 0) {
                allCandidates.get(remaining, TimeUnit.NANOSECONDS);
            }
        } catch (ExecutionException | TimeoutException ignored) {
            System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.WARNING, "[RESOURCE_API_DIAG] installable_fallback_timeout flowId=" + flowId + " elapsed=" + ResourceFlowDiagnostics.elapsed(started));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        List<RemoteMod> installable = new ArrayList<>();
        for (CompletableFuture<RemoteMod> candidate : candidates) {
            if (candidate.isDone() && !candidate.isCompletedExceptionally() && !candidate.isCancelled()) {
                RemoteMod project = candidate.getNow(null);
                if (project != null && !installable.contains(project)) {
                    installable.add(project);
                }
            } else {
                candidate.cancel(true);
            }
        }
        System.getLogger(McModSearchClient.class.getName()).log(System.Logger.Level.INFO, "[RESOURCE_API_DIAG] installable_fallback_complete flowId=" + flowId + " candidates=" + candidates.size() + " installable=" + installable.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(started));
        if (installable.isEmpty()) {
            return null;
        }
        return new Page(installable, (int) Math.ceil((double) all.size() / candidatePageSize));
    }

    static boolean hasInstallableVersion(RemoteMod project, DownloadProvider downloadProvider,
                                         String gameVersion, ModLoaderType loader) throws IOException {
        if (project == null || project.getData() == null) {
            return false;
        }
        Stream<RemoteMod.Version> versions;
        if (project.getData() instanceof CurseAddon) {
            versions = CurseForgeRemoteModRepository.MODS.getRemoteVersionsById(
                    project.getModID(), downloadProvider);
        } else if (project.getData() instanceof ModrinthRemoteModRepository.Project
                || project.getData() instanceof ModrinthRemoteModRepository.ProjectSearchResult) {
            versions = ModrinthRemoteModRepository.MODS.getRemoteVersionsById(project.getModID());
        } else {
            return false;
        }
        try (Stream<RemoteMod.Version> stream = versions) {
            return stream.anyMatch(version -> isInstallableVersion(version, gameVersion, loader));
        }
    }

    static boolean isInstallableVersion(RemoteMod.Version version, String gameVersion, ModLoaderType loader) {
        if (version == null || version.file() == null
                || version.file().url() == null || version.file().url().trim().isEmpty()
                || version.file().filename() == null || version.file().filename().trim().isEmpty()) {
            return false;
        }
        List<String> gameVersions = version.gameVersions();
        if (gameVersion != null && !gameVersion.trim().isEmpty()
                && gameVersions != null && !gameVersions.isEmpty()
                && !gameVersions.contains(gameVersion)) {
            return false;
        }
        List<ModLoaderType> loaders = version.loaders();
        return loader == null || loaders == null || loaders.isEmpty()
                || loaders.contains(loader) || loaders.contains(ModLoaderType.UNKNOWN);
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
