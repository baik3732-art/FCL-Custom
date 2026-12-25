/*
 * Hello Minecraft! Launcher
 * Copyright (C) 2021  huangyuhui <huanghongxun2008@126.com> and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
package com.tungsten.fclcore.mod.modrinth;

import static com.tungsten.fclcore.util.Lang.mapOf;
import static com.tungsten.fclcore.util.Logging.LOG;
import static com.tungsten.fclcore.util.Pair.pair;

import com.google.gson.annotations.SerializedName;
import com.google.gson.reflect.TypeToken;
import com.tungsten.fcl.FCLApp;
import com.tungsten.fcl.R;
import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.mod.LocalModFile;
import com.tungsten.fclcore.mod.ModLoaderType;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.RemoteModCache;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.util.DigestUtils;
import com.tungsten.fclcore.util.Lang;
import com.tungsten.fclcore.util.StringUtils;
import com.tungsten.fclcore.util.gson.JsonUtils;
import com.tungsten.fclcore.util.io.HttpRequest;
import com.tungsten.fclcore.util.io.NetworkUtils;
import com.tungsten.fclcore.util.io.ResponseCodeException;

import org.jetbrains.annotations.Nullable;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.net.URL;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

public final class ModrinthRemoteModRepository implements RemoteModRepository {
    public static final ModrinthRemoteModRepository MODS = new ModrinthRemoteModRepository("mod");
    public static final ModrinthRemoteModRepository MODPACKS = new ModrinthRemoteModRepository("modpack");
    public static final ModrinthRemoteModRepository RESOURCE_PACKS = new ModrinthRemoteModRepository("resourcepack");
    public static final ModrinthRemoteModRepository SHADER_PACKS = new ModrinthRemoteModRepository("shader");

    private static final String PREFIX = "https://api.modrinth.com";

    private final String projectType;

    private ModrinthRemoteModRepository(String projectType) {
        this.projectType = projectType;
    }

    @Override
    public Type getType() {
        return Type.MOD;
    }

    /** Modrinth requires a stable, uniquely identifying application User-Agent. */
    private static <T extends HttpRequest> T withModrinthUserAgent(T request) {
        String version = FCLApp.getAppContext().getString(R.string.app_version);
        request.header("User-Agent", "baik3732-art/FCL-Custom/" + version);
        return request;
    }

    private static boolean isMcimCandidate(URL candidate) {
        return candidate != null && "mod.mcimirror.top".equalsIgnoreCase(candidate.getHost());
    }

    private static String convertSortType(SortType sortType) {
        return switch (sortType) {
            case DATE_CREATED -> "newest";
            case POPULARITY, NAME, AUTHOR -> "relevance";
            case LAST_UPDATED -> "updated";
            case TOTAL_DOWNLOADS -> "downloads";
            default -> throw new IllegalArgumentException("Unsupported sort type " + sortType);
        };
    }

    @Override
    public SearchResult search(DownloadProvider downloadProvider, String gameVersion, @Nullable RemoteModRepository.Category category, int pageOffset, int pageSize, String searchFilter, SortType sort, SortOrder sortOrder) throws IOException {
        List<List<String>> facets = new ArrayList<>();
        facets.add(Collections.singletonList("project_type:" + projectType));
        if (StringUtils.isNotBlank(gameVersion)) {
            facets.add(Collections.singletonList("versions:" + gameVersion));
        }
        if (category != null && StringUtils.isNotBlank(category.id())) {
            facets.add(Collections.singletonList("categories:" + category.id()));
        }
        Map<String, String> query = mapOf(
                pair("query", searchFilter),
                pair("facets", JsonUtils.UGLY_GSON.toJson(facets)),
                pair("offset", Integer.toString(pageOffset * pageSize)),
                pair("limit", Integer.toString(pageSize)),
                pair("index", convertSortType(sort))
        );
        List<URL> candidates = downloadProvider.injectURLWithCandidates(NetworkUtils.withQuery(PREFIX + "/v2/search", query));
        long searchStarted = System.nanoTime();
        IOException exception = null;
        if (candidates == null || candidates.isEmpty()) throw new IOException("No Modrinth search URL candidates");
        for (URL candidate : candidates) {
            long candidateStarted = System.nanoTime();
            try {
                HttpRequest request = withModrinthUserAgent(HttpRequest.GET(candidate.toString()));
                request.filter((requestUrl, responseCode) -> {
                    if (responseCode / 100 != 2) throw new ResponseCodeException(requestUrl, responseCode);
                });
                Response<ProjectSearchResult> response = request.getJson(new TypeToken<Response<ProjectSearchResult>>() {
                }.getType());
                List<ProjectSearchResult> hits = response.getHits();
                if (hits == null) {
                    throw new IOException("Modrinth returned no search hit list");
                }
                List<RemoteMod> mods = hits.stream().filter(ProjectSearchResult::hasDownloadableVersion)
                        .map(ProjectSearchResult::toMod).collect(Collectors.toList());
                if (mods.isEmpty() && candidates.size() > 1 && isMcimCandidate(candidate)) {
                    if (exception == null) {
                        exception = new IOException("MCIM returned no downloadable Modrinth search results");
                    }
                    exception.addSuppressed(new IOException("Mirror cache miss for query: " + searchFilter));
                    continue;
                }
                return new SearchResult(mods.stream(), (int) Math.ceil((double) response.totalHits / pageSize));
            } catch (IOException e) {
                if (candidates.size() == 1) {
                    exception = e;
                } else {
                    if (exception == null) {
                        exception = new IOException("Failed to search addons");
                    }
                    exception.addSuppressed(e);
                }
            }
        }

        throw exception != null ? exception : new IOException("No candidates found");
    }

    @Override
    public Optional<RemoteMod.Version> getRemoteVersionByLocalFile(LocalModFile localModFile, Path file) throws IOException {
        String sha1 = DigestUtils.digestToString("SHA-1", file);

        LOG.info("Matching file " + file.getFileName() + " (sha1: " + sha1 + ") via " + PREFIX + "/v2/version_file/" + sha1);
        // SHA-1 按文件内容寻址，命中结果与负结果（404 未命中）均永久缓存
        ProjectVersion mod = RemoteModCache.getOrFetch("mr:sha1:" + sha1, RemoteModCache.TTL_PERMANENT,
                ProjectVersion.class, () -> {
                    try {
                        return withModrinthUserAgent(HttpRequest.GET(PREFIX + "/v2/version_file/" + sha1,
                                        pair("algorithm", "sha1")))
                                .getJson(ProjectVersion.class);
                    } catch (ResponseCodeException e) {
                        if (e.getResponseCode() == 404) {
                            return null;
                        } else {
                            throw e;
                        }
                    } catch (FileNotFoundException e) {
                        // HttpGetRequest 不检查状态码，404/410 直接从 getInputStream 抛出，
                        // 必须归为负缓存，否则每次扫描都会重复白查
                        return null;
                    }
                });
        return mod == null ? Optional.empty() : mod.toVersion();
    }

    /**
     * 批量按 SHA-1 反查 Modrinth 文件，返回 SHA-1 → 文件 的映射，用于整合包导出时补全下载地址与大小。
     */
    public static Map<String, ProjectVersionFile> matchFilesBySha1(Collection<String> sha1s) throws IOException {
        if (sha1s.isEmpty()) {
            return Collections.emptyMap();
        }

        Map<String, BulkFiles> response = withModrinthUserAgent(HttpRequest.POST(PREFIX + "/v2/version_files"))
                .json(mapOf(pair("hashes", sha1s), pair("algorithm", "sha1")))
                .getJson(new TypeToken<Map<String, BulkFiles>>() {
                }.getType());

        Map<String, ProjectVersionFile> result = new HashMap<>();
        for (Map.Entry<String, BulkFiles> entry : response.entrySet()) {
            List<ProjectVersionFile> files = entry.getValue().files();
            if (files == null || files.isEmpty()) {
                continue;
            }
            files.stream().filter(ProjectVersionFile::primary).findFirst()
                    .or(() -> files.stream().findFirst())
                    .ifPresent(file -> result.put(entry.getKey(), file));
        }
        return result;
    }

    @Override
    public RemoteMod getModById(String id) throws IOException {
        String modId = StringUtils.removePrefix(id, "local-");
        Project project = RemoteModCache.getOrFetch("mr:mod:" + modId, RemoteModCache.TTL_DETAIL,
                Project.class, () -> {
                    HttpRequest request = withModrinthUserAgent(HttpRequest.GET(PREFIX + "/v2/project/" + modId));
                    request.filter((requestUrl, status) -> {
                    });
                    return request.getJson(Project.class);
                });
        return project.toMod();
    }

    @Override
    public RemoteMod.File getModFile(String modId, String fileId) throws IOException {
        throw new UnsupportedOperationException();
    }

    @Override
    public Stream<RemoteMod.Version> getRemoteVersionsById(String id) throws IOException {
        return getRemoteVersionsById(id, null);
    }

    /**
     * Load project versions through the same official/mirror candidate chain used by search.
     * The cache key intentionally remains source/project based so search filtering, list
     * prefetch and the detail page share one result regardless of which candidate won.
     */
    public Stream<RemoteMod.Version> getRemoteVersionsById(
            String id, @Nullable DownloadProvider downloadProvider) throws IOException {
        String modId = StringUtils.removePrefix(id, "local-");
        List<ProjectVersion> versions = RemoteModCache.getOrFetch("mr:ver:" + modId, RemoteModCache.TTL_VERSIONS,
                JsonUtils.listTypeOf(ProjectVersion.class).getType(),
                () -> {
                    String endpoint = PREFIX + "/v2/project/" + modId + "/version";
                    List<URL> candidates;
                    if (downloadProvider == null) {
                        candidates = Collections.singletonList(NetworkUtils.toURL(endpoint));
                    } else {
                        List<URL> injected = downloadProvider.injectURLWithCandidates(endpoint);
                        candidates = injected == null ? Collections.emptyList() : injected;
                    }
                    if (candidates.isEmpty()) {
                        throw new IOException("No Modrinth version URL candidates for " + modId);
                    }

                    IOException failure = null;
                    for (URL candidate : candidates) {
                        try {
                            HttpRequest request = withModrinthUserAgent(HttpRequest.GET(candidate.toString()));
                            request.filter((requestUrl, status) -> {
                                if (status / 100 != 2) {
                                    throw new ResponseCodeException(requestUrl, status);
                                }
                            });
                            List<ProjectVersion> list = request.getJson(new TypeToken<List<ProjectVersion>>() {
                            }.getType());
                            if (list == null) {
                                throw new IOException("Modrinth returned a null version list for " + modId);
                            }
                            if (list.isEmpty() && candidates.size() > 1 && isMcimCandidate(candidate)) {
                                if (failure == null) {
                                    failure = new IOException("MCIM returned an empty Modrinth version list for " + modId);
                                }
                                failure.addSuppressed(new IOException("Mirror cache miss for project " + modId));
                                continue;
                            }
                            return list;
                        } catch (IOException e) {
                            if (failure == null) {
                                failure = new IOException("Failed to fetch Modrinth versions for " + modId);
                            }
                            failure.addSuppressed(e);
                        }
                    }
                    throw failure != null ? failure : new IOException("No Modrinth version candidate succeeded");
                });
        return versions.stream().map(ProjectVersion::toVersion).flatMap(Lang::toStream);
    }

    public List<Category> getCategoriesImpl() throws IOException {
        List<Category> categories = RemoteModCache.getOrFetch("mr:cat:" + projectType, RemoteModCache.TTL_CATEGORIES,
                JsonUtils.listTypeOf(Category.class).getType(),
                () -> {
                    long started = System.nanoTime();
                    HttpRequest request = withModrinthUserAgent(HttpRequest.GET(PREFIX + "/v2/tag/category"));
                    request.filter((requestUrl, status) -> {
                    });
                    List<Category> list = request.getJson(new TypeToken<List<Category>>() {
                    }.getType());
                    return list;
                });
        return categories.stream().filter(category -> category.projectType().equals(projectType)).collect(Collectors.toList());
    }

    @Override
    public Stream<RemoteModRepository.Category> getCategories() throws IOException {
        return getCategoriesImpl().stream().map(Category::toCategory);
    }

    public record Category(String icon, String name,
                           @SerializedName("project_type") String projectType) {
        public Category() {
            this("", "", "");
        }

        @Override
        public String projectType() {
            return projectType;
        }

        public RemoteModRepository.Category toCategory() {
            return new RemoteModRepository.Category(
                    this,
                    name,
                    Collections.emptyList());
        }
    }

    /**
     * @param body A long body describing project in detail.
     */
    public record Project(String slug, String title, String description, List<String> categories,
                          String body, @SerializedName("project_type") String projectType,
                          int downloads, @SerializedName("icon_url") String iconUrl, String id,
                          String team, Instant published, Instant updated, List<String> versions,
                          @SerializedName("gallery") List<Screenshot> screenshots) implements RemoteMod.IMod {

        @Override
        public String projectType() {
            return projectType;
        }

        @Override
        public String iconUrl() {
            return iconUrl;
        }

        @Override
        public List<Screenshot> screenshots() {
            return screenshots;
        }

        @Override
        public List<RemoteMod> loadDependencies(RemoteModRepository modRepository) throws IOException {
            Set<RemoteMod.Dependency> dependencies = modRepository.getRemoteVersionsById(id())
                    .flatMap(version -> version.dependencies().stream())
                    .collect(Collectors.toSet());
            List<RemoteMod> mods = new ArrayList<>();
            for (RemoteMod.Dependency dependency : dependencies) {
                mods.add(dependency.load());
            }
            return mods;
        }

        @Override
        public Stream<RemoteMod.Version> loadVersions(RemoteModRepository modRepository) throws IOException {
            return modRepository.getRemoteVersionsById(id());
        }

        @Override
        public List<RemoteMod.Screenshot> loadScreenshots(RemoteModRepository modRepository) {
            List<RemoteMod.Screenshot> screenshotList = new ArrayList<>();
            for (Screenshot screenshot : this.screenshots) {
                screenshotList.add(new RemoteMod.Screenshot(screenshot.url, screenshot.title, screenshot.description));
            }
            return screenshotList;
        }

        public RemoteMod toMod() {
            String iconUrl = Optional.ofNullable(this.iconUrl).orElse("");

            return new RemoteMod(
                    slug,
                    "",
                    title,
                    description,
                    categories,
                    String.format("https://modrinth.com/%s/%s", projectType, id),
                    iconUrl,
                    this,
                    downloads,
                    id
            );
        }
    }

    public record Dependency(@SerializedName("version_id") String versionId,
                             @SerializedName("project_id") String projectId,
                             @SerializedName("dependency_type") String dependencyType) {

        @Override
        public String versionId() {
            return versionId;
        }

        @Override
        public String projectId() {
            return projectId;
        }

        @Override
        public String dependencyType() {
            return dependencyType;
        }
    }

    public record ProjectVersion(String name,
                                 @SerializedName("version_number") String versionNumber,
                                 String changelog, List<Dependency> dependencies,
                                 @SerializedName("game_versions") List<String> gameVersions,
                                 @SerializedName("version_type") String versionType,
                                 List<String> loaders, boolean featured, String id,
                                 @SerializedName("project_id") String projectId,
                                 @SerializedName("author_id") String authorId,
                                 @SerializedName("date_published") Instant datePublished,
                                 int downloads,
                                 @SerializedName("changelog_url") String changelogUrl,
                                 List<ProjectVersionFile> files) implements RemoteMod.IVersion {
        private static final Map<String, RemoteMod.DependencyType> DEPENDENCY_TYPE = mapOf(
                pair("required", RemoteMod.DependencyType.REQUIRED),
                pair("optional", RemoteMod.DependencyType.OPTIONAL),
                pair("embedded", RemoteMod.DependencyType.EMBEDDED),
                pair("incompatible", RemoteMod.DependencyType.INCOMPATIBLE)
        );

        @Override
        public String versionNumber() {
            return versionNumber;
        }

        @Override
        public List<String> gameVersions() {
            return gameVersions;
        }

        @Override
        public String versionType() {
            return versionType;
        }

        @Override
        public String projectId() {
            return projectId;
        }

        @Override
        public String authorId() {
            return authorId;
        }

        @Override
        public Instant datePublished() {
            return datePublished;
        }

        @Override
        public String changelogUrl() {
            return changelogUrl;
        }

        @Override
        public RemoteMod.Type getType() {
            return RemoteMod.Type.MODRINTH;
        }

        public Optional<RemoteMod.Version> toVersion() {
            RemoteMod.VersionType type;
            if ("release".equals(versionType)) {
                type = RemoteMod.VersionType.Release;
            } else if ("beta".equals(versionType)) {
                type = RemoteMod.VersionType.Beta;
            } else if ("alpha".equals(versionType)) {
                type = RemoteMod.VersionType.Alpha;
            } else {
                type = RemoteMod.VersionType.Release;
            }

            List<ProjectVersionFile> safeFiles = files == null ? Collections.emptyList() : files;
            ProjectVersionFile selectedFile = safeFiles.stream()
                    .filter(file -> file != null && !StringUtils.isBlank(file.url()) && !StringUtils.isBlank(file.filename()))
                    .findFirst().orElse(null);
            if (selectedFile == null) return Optional.empty();

            List<Dependency> safeDependencies = dependencies == null ? Collections.emptyList() : dependencies;
            List<String> safeGameVersions = gameVersions == null ? Collections.emptyList() : gameVersions;
            List<String> safeLoaders = loaders == null ? Collections.emptyList() : loaders;

            return Optional.of(new RemoteMod.Version(
                    this,
                    projectId,
                    name,
                    versionNumber,
                    changelog,
                    datePublished,
                    type,
                    selectedFile.toFile(),
                    safeDependencies.stream().filter(Objects::nonNull).map(dependency -> {
                        if (dependency.projectId == null) {
                            return RemoteMod.Dependency.ofBroken();
                        }

                        if (!DEPENDENCY_TYPE.containsKey(dependency.dependencyType)) {
                            throw new IllegalStateException("Broken datas");
                        }

                        return RemoteMod.Dependency.ofGeneral(DEPENDENCY_TYPE.get(dependency.dependencyType), MODS, dependency.projectId);
                    }).filter(Objects::nonNull).collect(Collectors.toList()),
                    safeGameVersions,
                    safeLoaders.stream().filter(Objects::nonNull).flatMap(loader -> {
                        if ("fabric".equalsIgnoreCase(loader))
                            return Stream.of(ModLoaderType.FABRIC);
                        else if ("forge".equalsIgnoreCase(loader))
                            return Stream.of(ModLoaderType.FORGE);
                        else if ("neoforge".equalsIgnoreCase(loader))
                            return Stream.of(ModLoaderType.NEO_FORGED);
                        else if ("quilt".equalsIgnoreCase(loader))
                            return Stream.of(ModLoaderType.QUILT);
                        else if ("liteloader".equalsIgnoreCase(loader))
                            return Stream.of(ModLoaderType.LITE_LOADER);
                        else return Stream.empty();
                    }).collect(Collectors.toList())
            ));
        }
    }

    /**
     * @see <a href="https://docs.modrinth.com/operations/getversionfromhashes/">批量反查响应中的 Version 对象</a>
     */
    private record BulkFiles(List<ProjectVersionFile> files) {
    }

    public record ProjectVersionFile(Map<String, String> hashes, String url, String filename,
                                     boolean primary, int size) {

        public RemoteMod.File toFile() {
            return new RemoteMod.File(hashes == null ? Collections.emptyMap() : hashes, url, filename);
        }
    }

    public record ProjectSearchResult(String slug, String title, String description,
                                      List<String> categories,
                                      @SerializedName("project_type") String projectType,
                                      int downloads, @SerializedName("icon_url") String iconUrl,
                                      @SerializedName("project_id") String projectId, String author,
                                      List<String> versions,
                                      @SerializedName("date_created") Instant dateCreated,
                                      @SerializedName("date_modified") Instant dateModified,
                                      @SerializedName("latest_version") String latestVersion) implements RemoteMod.IMod {

        @Override
        public String projectType() {
            return projectType;
        }

        @Override
        public String iconUrl() {
            return iconUrl;
        }

        @Override
        public String projectId() {
            return projectId;
        }

        @Override
        public Instant dateCreated() {
            return dateCreated;
        }

        @Override
        public Instant dateModified() {
            return dateModified;
        }

        @Override
        public String latestVersion() {
            return latestVersion;
        }

        /**
         * Modrinth search hits expose both latest_version and versions. Some valid hits
         * have a populated versions list while latest_version is absent (for example,
         * when the API cannot select one canonical latest version for the query).
         * Do not discard those projects: their version list can still be loaded by ID.
         */
        public boolean hasDownloadableVersion() {
            return StringUtils.isNotBlank(projectId)
                    && StringUtils.isNotBlank(title)
                    && (StringUtils.isNotBlank(latestVersion)
                    || (versions != null && !versions.isEmpty()));
        }

        @Override
        public List<RemoteMod> loadDependencies(RemoteModRepository modRepository) throws IOException {
            Set<RemoteMod.Dependency> dependencies = modRepository.getRemoteVersionsById(projectId())
                    .flatMap(version -> version.dependencies().stream())
                    .collect(Collectors.toSet());
            List<RemoteMod> mods = new ArrayList<>();
            for (RemoteMod.Dependency dependency : dependencies) {
                mods.add(dependency.load());
            }
            return mods;
        }

        @Override
        public Stream<RemoteMod.Version> loadVersions(RemoteModRepository modRepository) throws IOException {
            return modRepository.getRemoteVersionsById(projectId());
        }

        @Override
        public List<RemoteMod.Screenshot> loadScreenshots(RemoteModRepository modRepository) throws IOException {
            //由于直接搜索得到的截图信息只有链接，没有标题、描述等信息，所以需要直接获取这个Mod的详细信息
            return modRepository.getModById(projectId()).getData().loadScreenshots(modRepository);
        }

        public RemoteMod toMod() {
            String iconUrl = Optional.ofNullable(this.iconUrl).orElse("");

            return new RemoteMod(
                    slug,
                    author,
                    title,
                    description,
                    categories,
                    String.format("https://modrinth.com/%s/%s", projectType, projectId),
                    iconUrl,
                    this,
                    downloads,
                    projectId
            );
        }
    }

    public static class Response<T> {
        private final int offset;

        private final int limit;

        @SerializedName("total_hits")
        private final int totalHits;

        private final List<T> hits;

        public Response() {
            this(0, 0, Collections.emptyList());
        }

        public Response(int offset, int limit, List<T> hits) {
            this.offset = offset;
            this.limit = limit;
            this.totalHits = hits.size();
            this.hits = hits;
        }

        public int getOffset() {
            return offset;
        }

        public int getLimit() {
            return limit;
        }

        public int getTotalHits() {
            return totalHits;
        }

        public List<T> getHits() {
            return hits;
        }
    }

    public record Screenshot(String url, @SerializedName("raw_url") String rawUrl, boolean featured,
                             String title, String description, Instant created, int ordering) {

        @Override
        public String rawUrl() {
            return rawUrl;
        }
    }
}
