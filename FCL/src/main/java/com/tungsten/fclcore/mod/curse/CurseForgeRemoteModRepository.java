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
package com.tungsten.fclcore.mod.curse;

import static com.tungsten.fclcore.util.Lang.mapOf;
import static com.tungsten.fclcore.util.Logging.LOG;
import static com.tungsten.fclcore.util.Pair.pair;

import com.google.gson.reflect.TypeToken;
import com.tungsten.fcl.FCLApp;
import com.tungsten.fcl.R;
import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.download.DownloadProviderWrapper;
import com.tungsten.fclcore.download.MirrorSearchDownloadProvider;
import com.tungsten.fclcore.mod.LocalModFile;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.mod.RemoteModCache;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.util.MurmurHash2;
import com.tungsten.fclcore.util.Pair;
import com.tungsten.fclcore.util.StringUtils;
import com.tungsten.fclcore.util.gson.JsonUtils;
import com.tungsten.fclcore.util.io.HttpRequest;
import com.tungsten.fclcore.util.io.NetworkUtils;
import com.tungsten.fclcore.util.io.ResponseCodeException;

import org.jetbrains.annotations.Nullable;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.channels.SeekableByteChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import java.util.logging.Level;
import java.util.zip.Checksum;

public final class CurseForgeRemoteModRepository implements RemoteModRepository {

    private static final String PREFIX = "https://api.curseforge.com";
    private static final String apiKey = FCLApp.getAppContext().getString(R.string.curse_api_key);

    static {
        if (apiKey != null && !apiKey.isBlank() && !apiKey.equalsIgnoreCase("null")) {
            com.tungsten.fclcore.util.Logging.registerAccessToken(apiKey);
        }
    }

    private static final int WORD_PERFECT_MATCH_WEIGHT = 5;
    private static final int SEARCH_TIMEOUT_MILLIS = 8_000;
    private static volatile boolean officialApiKeyRejected;

    private static <R extends HttpRequest> R withApiKey(R request) {
        // build.gradle.kts serializes a missing secret as the literal string "null".
        // Never send that placeholder (or a blank value) as an API key.
        if (request.getUrl().startsWith(PREFIX)
                && apiKey != null && !apiKey.isBlank() && !apiKey.equalsIgnoreCase("null")) {
            request.header("X-API-KEY", apiKey);
        }
        return request;
    }

    public static boolean isAvailable() {
        return apiKey != null && !apiKey.isBlank() && !apiKey.equalsIgnoreCase("null");
    }

    /** Resolve official/mirror candidates and avoid a known-unusable official API key. */
    private static boolean isMirrorSearchProvider(@Nullable DownloadProvider provider) {
        // DownloadPage keeps a stable wrapper and swaps its delegate when the mode changes.
        while (provider instanceof DownloadProviderWrapper wrapper) {
            provider = wrapper.getProvider();
        }
        return provider instanceof MirrorSearchDownloadProvider;
    }

    private static List<URL> getCandidates(String baseUrl, @Nullable DownloadProvider downloadProvider) {
        List<URL> candidates;
        if (downloadProvider == null) {
            candidates = new ArrayList<>(Collections.singletonList(NetworkUtils.toURL(baseUrl)));
        } else {
            List<URL> injected = downloadProvider.injectURLWithCandidates(baseUrl);
            if (injected == null || injected.isEmpty()) {
                // Strict isolation: mirror mode must never silently fall back to api.curseforge.com.
                // An empty candidate list is surfaced to the caller as a clear request failure.
                candidates = isMirrorSearchProvider(downloadProvider)
                        ? new ArrayList<>()
                        : new ArrayList<>(Collections.singletonList(NetworkUtils.toURL(baseUrl)));
            } else {
                candidates = new ArrayList<>(injected);
            }
        }
        // CurseForge requires x-api-key. If absent or rejected, configured mirrors remain eligible.
        if (!isAvailable() || officialApiKeyRejected) {
            candidates.removeIf(candidate -> "api.curseforge.com".equalsIgnoreCase(candidate.getHost()));
        }
        return candidates;
    }

    private static boolean markOfficialApiKeyRejected(URL candidate, IOException error) {
        if ("api.curseforge.com".equalsIgnoreCase(candidate.getHost())
                && error instanceof ResponseCodeException response
                && response.getResponseCode() == 401) {
            officialApiKeyRejected = true;
            return true;
        }
        return false;
    }

    private static boolean shouldRetryVersionPage(IOException error) {
        if (error instanceof ResponseCodeException response) {
            int code = response.getResponseCode();
            return code == 408 || code == 429 || code >= 500;
        }
        return true; // Transport I/O failures: resets, timeouts, DNS and TLS handshake errors.
    }

    private static Response<List<CurseAddon.LatestFile>> fetchVersionPage(
            String pageUrl, URL candidate, long diagnosticId, boolean worldVersions) throws IOException {
        IOException lastFailure = null;
        Long flowId = ResourceFlowDiagnostics.currentFlowIdOrNull();
        for (int attempt = 1; attempt <= 3; attempt++) {
            final int attemptNumber = attempt;
            long attemptStarted = System.nanoTime();
            try {
                HttpRequest request = withApiKey(HttpRequest.GET(pageUrl));
                request.filter((requestUrl, responseCode) -> {
                    if (flowId != null) LOG.info("[RESOURCE_API_DIAG] http_status flowId=" + flowId + " source=CurseForge endpoint=versions status=" + responseCode + " attempt=" + attemptNumber);
                    if (worldVersions) {
                        LOG.info("[WORLD_DIAG] versions_http_status requestId=" + diagnosticId
                                + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                + " httpStatus=" + responseCode);
                    }
                    if (responseCode / 100 != 2) {
                        throw new ResponseCodeException(requestUrl, responseCode);
                    }
                });
                Response<List<CurseAddon.LatestFile>> response = request.getJson(new TypeToken<Response<List<CurseAddon.LatestFile>>>() {
                }.getType());
                if (flowId != null) LOG.info("[RESOURCE_API_DIAG] versions_page_success flowId=" + flowId + " source=CurseForge count=" + (response == null || response.data() == null ? -1 : response.data().size()) + " attempt=" + attempt + " elapsed=" + ResourceFlowDiagnostics.elapsed(attemptStarted));
                return response;
            } catch (IOException e) {
                lastFailure = e;
                if (flowId != null) LOG.log(Level.WARNING, "[RESOURCE_API_DIAG] versions_page_failed flowId=" + flowId + " source=CurseForge attempt=" + attempt + " error=" + ResourceFlowDiagnostics.errorType(e) + " elapsed=" + ResourceFlowDiagnostics.elapsed(attemptStarted), e);
                if (markOfficialApiKeyRejected(candidate, e)) {
                    LOG.warning("[CF_DIAG] official_api_key_rejected; official endpoint disabled for this app session");
                }
                if (!shouldRetryVersionPage(e) || attempt == 3) break;
                try {
                    Thread.sleep(250L * attempt);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted while retrying CurseForge version page", interrupted);
                }
            }
        }
        throw lastFailure != null ? lastFailure : new IOException("CurseForge version page request failed");
    }

    private static final class PartialVersionFetchException extends IOException {
        private final List<CurseAddon.LatestFile> files;

        private PartialVersionFetchException(String projectId, String candidate, int failedIndex,
                                             List<CurseAddon.LatestFile> files, IOException cause) {
            super("Partial CurseForge version list for " + projectId + ": " + files.size()
                    + " files retained before index " + failedIndex + " failed on " + candidate, cause);
            this.files = Collections.unmodifiableList(new ArrayList<>(files));
        }
    }

    private final Type type;
    private final int section;

    public CurseForgeRemoteModRepository(Type type, int section) {
        this.type = type;
        this.section = section;
    }

    @Override
    public Type getType() {
        return type;
    }

    private int toModsSearchSortField(SortType sort) {
        // https://docs.curseforge.com/#tocS_ModsSearchSortField
        switch (sort) {
            case DATE_CREATED:
                return 1;
            case POPULARITY:
                return 2;
            case LAST_UPDATED:
                return 3;
            case NAME:
                return 4;
            case AUTHOR:
                return 5;
            case TOTAL_DOWNLOADS:
                return 6;
            default:
                return 8;
        }
    }

    private String toSortOrder(SortOrder sortOrder) {
        // https://docs.curseforge.com/#tocS_SortOrder
        switch (sortOrder) {
            case ASC:
                return "asc";
            case DESC:
                return "desc";
        }
        return "asc";
    }

    private static int remainingSearchTimeoutMillis(long deadlineNanos) throws SocketTimeoutException {
        long remainingNanos = deadlineNanos - System.nanoTime();
        if (remainingNanos <= 0L) {
            throw new SocketTimeoutException("CurseForge search exceeded the 8-second total deadline");
        }
        return (int) Math.max(1L, Math.min(Integer.MAX_VALUE,
                (remainingNanos + 999_999L) / 1_000_000L));
    }

    private int calculateTotalPages(Response<List<CurseAddon>> response, int pageSize) {
        return (int) Math.ceil((double) Math.min(response.pagination.totalCount, 10000) / pageSize);
    }

    @Override
    public SearchResult search(DownloadProvider downloadProvider, String gameVersion, @Nullable RemoteModRepository.Category category, int pageOffset, int pageSize, String searchFilter, SortType sortType, SortOrder sortOrder) throws IOException {
        int categoryId = 0;
        if (category != null) categoryId = ((CurseAddon.Category) category.self()).id();
        var query = new LinkedHashMap<String, String>();
        query.put("gameId", "432");
        query.put("classId", Integer.toString(section));
        if (categoryId != 0)
            query.put("categoryId", Integer.toString(categoryId));
        // An empty gameVersion is the "all versions" state used by the World page.
        // Sending gameVersion= as an explicit empty query parameter can be interpreted
        // differently by CurseForge and some mirrors, producing empty search results.
        if (StringUtils.isNotBlank(gameVersion)) {
            query.put("gameVersion", gameVersion);
        }
        query.put("searchFilter", searchFilter);
        query.put("sortField", Integer.toString(toModsSearchSortField(sortType)));
        query.put("sortOrder", toSortOrder(sortOrder));
        query.put("index", Integer.toString(pageOffset * pageSize));
        query.put("pageSize", Integer.toString(pageSize));

        final boolean worldSearch = section == SECTION_WORLD;
        final long diagnosticId = WorldSearchDiagnostics.currentOrNewRequestId();
        final long diagnosticStartedNanos = System.nanoTime();
        final Long resourceFlowId = ResourceFlowDiagnostics.currentFlowIdOrNull();
        if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] request_begin flowId=" + resourceFlowId + " source=CurseForge endpoint=search section=" + section + " provider=" + WorldSearchDiagnostics.providerName(downloadProvider));
        if (worldSearch) {
            LOG.info("[WORLD_DIAG] search_begin requestId=" + diagnosticId
                    + " gameId=432 classId=" + section
                    + " categoryId=" + categoryId
                    + " gameVersionSet=" + StringUtils.isNotBlank(gameVersion)
                    + " searchFilterLength=" + (searchFilter == null ? 0 : searchFilter.length())
                    + " pageOffset=" + pageOffset + " pageSize=" + pageSize
                    + " sort=" + sortType + "/" + sortOrder
                    + " provider=" + WorldSearchDiagnostics.providerName(downloadProvider)
                    + " apiKeyConfigured=" + isAvailable()
                    + " officialApiKeyRejected=" + officialApiKeyRejected);
        }

        Response<List<CurseAddon>> selectedResponse = null;
        List<CurseAddon> availableAddons = Collections.emptyList();
        IOException exception = null;
        boolean receivedValidResponse = false;
        long searchDeadlineNanos = System.nanoTime() + SEARCH_TIMEOUT_MILLIS * 1_000_000L;
        List<URL> candidates = getCandidates(NetworkUtils.withQuery(PREFIX + "/v1/mods/search", query), downloadProvider);
        if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] candidates flowId=" + resourceFlowId + " source=CurseForge count=" + candidates.size() + " urls=" + WorldSearchDiagnostics.candidateList(candidates));
        if (worldSearch) {
            LOG.info("[WORLD_DIAG] search_candidates requestId=" + diagnosticId
                    + " candidates=" + WorldSearchDiagnostics.candidateList(candidates));
        }
        for (URL candidate : candidates) {
            int remainingTimeoutMillis;
            try {
                remainingTimeoutMillis = remainingSearchTimeoutMillis(searchDeadlineNanos);
            } catch (SocketTimeoutException timeout) {
                LOG.warning("[CF_DIAG] search_timeout elapsedMs=" + SEARCH_TIMEOUT_MILLIS
                        + " candidatesRemaining=" + (candidates.size() - candidates.indexOf(candidate)));
                if (exception == null) {
                    exception = timeout;
                } else {
                    exception.addSuppressed(timeout);
                }
                break;
            }
            long candidateStarted = System.nanoTime();
            LOG.info("[CF_DIAG] search_request candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                    + " remainingTimeoutMs=" + remainingTimeoutMillis);
            if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] candidate_begin flowId=" + resourceFlowId + " source=CurseForge url=" + WorldSearchDiagnostics.safeUrl(candidate) + " timeoutMs=" + remainingTimeoutMillis);
            try {
                HttpRequest request = withApiKey(HttpRequest.GET(candidate.toString()));
                request.timeout(remainingTimeoutMillis);
                request.filter((requestUrl, responseCode) -> {
                    if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] http_status flowId=" + resourceFlowId + " source=CurseForge endpoint=search status=" + responseCode + " elapsed=" + ResourceFlowDiagnostics.elapsed(candidateStarted));
                    if (worldSearch) {
                        LOG.info("[WORLD_DIAG] search_http_status requestId=" + diagnosticId
                                + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                + " httpStatus=" + responseCode);
                    }
                    if (responseCode / 100 != 2) {
                        throw new ResponseCodeException(requestUrl, responseCode);
                    }
                });
                Response<List<CurseAddon>> candidateResponse = request
                        .getJson(new TypeToken<Response<List<CurseAddon>>>() {
                        }.getType());
                if (worldSearch) {
                    LOG.info("[WORLD_DIAG] search_http_success requestId=" + diagnosticId
                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                            + " responseBody=" + (candidateResponse == null ? "null" : "present")
                            + " rawCount=" + (candidateResponse == null || candidateResponse.data() == null
                            ? -1 : candidateResponse.data().size())
                            + " totalCount=" + (candidateResponse == null || candidateResponse.pagination() == null
                            ? -1 : candidateResponse.pagination().totalCount()));
                }
                if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] response_received flowId=" + resourceFlowId + " source=CurseForge raw=" + (candidateResponse == null || candidateResponse.data() == null ? -1 : candidateResponse.data().size()) + " elapsed=" + ResourceFlowDiagnostics.elapsed(candidateStarted));
                if (candidateResponse == null || candidateResponse.data() == null) {
                    LOG.warning("[CF_DIAG] search_empty_body candidate=" + WorldSearchDiagnostics.safeUrl(candidate) + "; trying next candidate");
                    receivedValidResponse = true;
                    continue;
                }

                List<CurseAddon> candidateAddons = new ArrayList<>();
                int rejectedNullProject = 0;
                int rejectedUnavailableProject = 0;
                int rejectedDistributionFalseOrNull = 0;
                int rejectedNoFileMetadata = 0;
                int rejectedNoUsableFile = 0;
                for (CurseAddon addon : candidateResponse.data()) {
                    if (addon == null) {
                        rejectedNullProject++;
                    } else if (!addon.isAvailable()) {
                        rejectedUnavailableProject++;
                    } else if (!addon.allowModDistribution()) {
                        rejectedDistributionFalseOrNull++;
                    } else if (addon.latestFiles() == null || addon.latestFiles().isEmpty()) {
                        rejectedNoFileMetadata++;
                    } else if (!addon.hasAvailableFile()) {
                        rejectedNoUsableFile++;
                    } else {
                        candidateAddons.add(addon);
                    }
                }
                if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] filtered flowId=" + resourceFlowId + " source=CurseForge raw=" + candidateResponse.data().size() + " kept=" + candidateAddons.size() + " rejectedNull=" + rejectedNullProject + " rejectedUnavailable=" + rejectedUnavailableProject + " rejectedDistribution=" + rejectedDistributionFalseOrNull + " rejectedNoFileMetadata=" + rejectedNoFileMetadata + " rejectedNoUsableFile=" + rejectedNoUsableFile);
                if (worldSearch) {
                    LOG.info("[WORLD_DIAG] search_filter_summary requestId=" + diagnosticId
                            + " raw=" + candidateResponse.data().size()
                            + " kept=" + candidateAddons.size()
                            + " rejectedNull=" + rejectedNullProject
                            + " rejectedUnavailable=" + rejectedUnavailableProject
                            + " rejectedDistributionFalseOrNull=" + rejectedDistributionFalseOrNull
                            + " rejectedNoFileMetadata=" + rejectedNoFileMetadata
                            + " rejectedNoUsableFile=" + rejectedNoUsableFile);
                }
                if (candidateAddons.isEmpty()) {
                    LOG.warning("[CF_DIAG] search_no_downloadable_results candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                            + " rawCount=" + candidateResponse.data().size() + "; trying next candidate");
                    receivedValidResponse = true;
                    continue;
                }

                selectedResponse = candidateResponse;
                availableAddons = candidateAddons;
                LOG.info("[CF_DIAG] search_candidate_selected candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                        + " downloadableCount=" + availableAddons.size());
                if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] candidate_selected flowId=" + resourceFlowId + " source=CurseForge kept=" + availableAddons.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(candidateStarted));
                break;
            } catch (IOException e) {
                if (markOfficialApiKeyRejected(candidate, e)) {
                    LOG.warning("[CF_DIAG] official_api_key_rejected during search; official endpoint disabled for this app session");
                }
                if (System.nanoTime() >= searchDeadlineNanos || e instanceof SocketTimeoutException) {
                    LOG.warning("[CF_DIAG] search_timeout elapsedMs=" + SEARCH_TIMEOUT_MILLIS
                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate) + " error=" + WorldSearchDiagnostics.errorSummary(e));
                }
                LOG.warning("[CF_DIAG] search_candidate_failed candidate="
                        + WorldSearchDiagnostics.safeUrl(candidate)
                        + " error=" + WorldSearchDiagnostics.errorSummary(e));
                if (resourceFlowId != null) LOG.log(Level.WARNING, "[RESOURCE_API_DIAG] candidate_failed flowId=" + resourceFlowId + " source=CurseForge error=" + ResourceFlowDiagnostics.errorType(e) + " elapsed=" + ResourceFlowDiagnostics.elapsed(candidateStarted), e);
                if (worldSearch) {
                    LOG.log(Level.WARNING, "[WORLD_DIAG] search_candidate_failed requestId=" + diagnosticId
                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                            + " error=" + WorldSearchDiagnostics.errorSummary(e), e);
                }
                if (exception == null) {
                    exception = new IOException("All CurseForge search candidates failed");
                }
                exception.addSuppressed(e);
            }
        }

        if (selectedResponse == null) {
            if (resourceFlowId != null) LOG.warning("[RESOURCE_API_DIAG] request_empty flowId=" + resourceFlowId + " source=CurseForge validResponse=" + receivedValidResponse + " elapsed=" + ResourceFlowDiagnostics.elapsed(diagnosticStartedNanos));
            if (worldSearch) {
                LOG.warning("[WORLD_DIAG] search_finished requestId=" + diagnosticId
                        + " result=empty receivedValidResponse=" + receivedValidResponse
                        + " duration=" + WorldSearchDiagnostics.elapsed(diagnosticStartedNanos)
                        + " failure=" + WorldSearchDiagnostics.errorSummary(exception));
            }
            if (receivedValidResponse) {
                LOG.warning("[CF_DIAG] search_all_candidates_empty; returning an empty result instead of a network error");
                return new SearchResult(Collections.<RemoteMod>emptyList().stream(), 0);
            }
            throw exception != null ? exception : new IOException("No CurseForge search URL candidates");
        }

        if (searchFilter.isEmpty()) {
            if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] request_success flowId=" + resourceFlowId + " source=CurseForge count=" + availableAddons.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(diagnosticStartedNanos));
            if (worldSearch) {
                LOG.info("[WORLD_DIAG] search_finished requestId=" + diagnosticId
                        + " selectedCount=" + availableAddons.size()
                        + " totalPages=" + calculateTotalPages(selectedResponse, pageSize)
                        + " duration=" + WorldSearchDiagnostics.elapsed(diagnosticStartedNanos));
            }
            return new SearchResult(availableAddons.stream().map(CurseAddon::toMod),
                    calculateTotalPages(selectedResponse, pageSize));
        }

        String lowerCaseSearchFilter = searchFilter.toLowerCase(Locale.ROOT);
        Map<String, Integer> searchFilterWords = new HashMap<>();
        for (String s : StringUtils.tokenize(lowerCaseSearchFilter)) {
            searchFilterWords.merge(s, 1, Integer::sum);
        }

        StringUtils.LevCalculator levCalculator = new StringUtils.LevCalculator();
        String normalizedSearchFilter = normalizeRelevanceKey(lowerCaseSearchFilter);

        if (worldSearch) {
            LOG.info("[WORLD_DIAG] search_finished requestId=" + diagnosticId
                    + " selectedCount=" + availableAddons.size()
                    + " totalPages=" + calculateTotalPages(selectedResponse, pageSize)
                    + " duration=" + WorldSearchDiagnostics.elapsed(diagnosticStartedNanos));
        }
        if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] request_success flowId=" + resourceFlowId + " source=CurseForge count=" + availableAddons.size() + " filteredByRelevance=true elapsed=" + ResourceFlowDiagnostics.elapsed(diagnosticStartedNanos));
        return new SearchResult(availableAddons.stream().map(CurseAddon::toMod).map(remoteMod -> {
            String lowerCaseResult = remoteMod.getTitle().toLowerCase(Locale.ROOT);
            String normalizedResult = normalizeRelevanceKey(lowerCaseResult);
            int score;
            if (normalizedResult.equals(normalizedSearchFilter)) {
                score = 3_000_000;
            } else if (normalizedResult.startsWith(normalizedSearchFilter)) {
                score = 2_000_000;
            } else {
                int diff = levCalculator.calc(normalizedSearchFilter, normalizedResult);
                for (String s : StringUtils.tokenize(lowerCaseResult)) {
                    if (searchFilterWords.containsKey(s)) {
                        diff -= WORD_PERFECT_MATCH_WEIGHT * searchFilterWords.get(s) * s.length();
                    }
                }
                score = -diff;
            }
            return pair(remoteMod, score);
        }).sorted(Comparator.comparingInt((Pair<RemoteMod, Integer> p) -> p.getValue()).reversed()).map(Pair::getKey),
                calculateTotalPages(selectedResponse, pageSize));
    }

    /** 归一化为仅含字母数字的小写串，用于忽略空格/标点/大小写差异的匹配比较 */
    private static String normalizeRelevanceKey(String s) {
        StringBuilder result = new StringBuilder(s.length());
        for (char c : s.toCharArray()) {
            if (Character.isLetterOrDigit(c)) {
                result.append(Character.toLowerCase(c));
            }
        }
        return result.toString();
    }

    /**
     * 计算 CurseForge 文件指纹：剔除空白符（0x9/0xa/0xd/0x20）后计算 MurmurHash2。
     * 采用流式两遍扫描（1MB 缓冲），不在内存中保留整个过滤后的文件，避免大文件 OOM。
     */
    public static long calculateFingerprint(Path file) throws IOException {
        try (SeekableByteChannel channel = Files.newByteChannel(file, StandardOpenOption.READ)) {
            long startPosition = channel.position();

            byte[] bufferArray = new byte[1024 * 1024];
            ByteBuffer buffer = ByteBuffer.wrap(bufferArray);

            // 第一遍：统计过滤空白符后的总长度
            long filteredLength = 0;
            while (channel.read(buffer) > 0) {
                int len = buffer.position();
                for (int i = 0; i < len; i++) {
                    byte b = bufferArray[i];
                    if (b != 0x9 && b != 0xa && b != 0xd && b != 0x20) {
                        filteredLength++;
                    }
                }
                buffer.clear();
            }

            channel.position(startPosition);

            // 第二遍：原地剔除空白符，喂给流式哈希
            Checksum hasher = MurmurHash2.hash32(filteredLength, 1);
            while (channel.read(buffer) > 0) {
                int len = buffer.position();

                int pos = 0;
                while (pos < len) {
                    byte b = bufferArray[pos];
                    if (b == 0x9 || b == 0xa || b == 0xd || b == 0x20) {
                        break;
                    }
                    pos++;
                }

                if (pos < len) {
                    int pos2 = pos + 1;
                    while (pos2 < len) {
                        byte b = bufferArray[pos2];
                        if (b != 0x9 && b != 0xa && b != 0xd && b != 0x20) {
                            bufferArray[pos++] = b;
                        }
                        pos2++;
                    }
                }

                hasher.update(bufferArray, 0, pos);
                buffer.clear();
            }
            return hasher.getValue();
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw new IOException(e);
        }
    }

    @Override
    public Optional<RemoteMod.Version> getRemoteVersionByLocalFile(LocalModFile localModFile, Path file) throws IOException {
        return getRemoteVersionByLocalFile(localModFile, file, null);
    }

    /**
     * Fingerprint lookup with the same URL candidates used by the search provider.
     * The API key is attached only to the official CurseForge host by withApiKey().
     */
    public Optional<RemoteMod.Version> getRemoteVersionByLocalFile(
            LocalModFile localModFile, Path file, @Nullable DownloadProvider downloadProvider) throws IOException {
        long hash = calculateFingerprint(file);
        // Workaround for https://github.com/HMCL-dev/HMCL/issues/4597
        // 1.20.1 Forge GeckoLib（id=388172）与wonderland.jar real one（id=1634457）
        if (hash == 811513880 || hash == 252446230) {
            return Optional.empty();
        }

        String endpoint = PREFIX + "/v1/fingerprints/432";
        LOG.info("Matching file " + file.getFileName() + " (fingerprint: " + hash + ") via candidate endpoints");
        // 指纹按文件内容寻址，命中结果与负结果（未命中）均永久缓存
        CurseAddon.LatestFile match = RemoteModCache.getOrFetch("cf:fp:" + hash, RemoteModCache.TTL_PERMANENT,
                CurseAddon.LatestFile.class, () -> {
                    IOException failure = null;
                    for (URL candidate : getCandidates(endpoint, downloadProvider)) {
                        try {
                            LOG.info("[CF_DIAG] fingerprint_request candidate=" + WorldSearchDiagnostics.safeUrl(candidate));
                            Response<FingerprintMatchesResult> response = withApiKey(HttpRequest.POST(candidate.toString()))
                                    .json(mapOf(pair("fingerprints", Collections.singletonList(hash))))
                                    .getJson(new TypeToken<Response<FingerprintMatchesResult>>() {
                                    }.getType());

                            if (response.data().exactMatches() == null || response.data().exactMatches().isEmpty()) {
                                return null;
                            }
                            return response.data().exactMatches().get(0).file();
                        } catch (IOException e) {
                            if (markOfficialApiKeyRejected(candidate, e)) {
                                LOG.warning("[CF_DIAG] official_api_key_rejected during fingerprint lookup; official endpoint disabled for this app session");
                            }
                            LOG.warning("[CF_DIAG] fingerprint_candidate_failed candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                    + " error=" + WorldSearchDiagnostics.errorSummary(e));
                            if (failure == null) {
                                failure = new IOException("All CurseForge fingerprint candidates failed");
                            }
                            failure.addSuppressed(e);
                        }
                    }
                    if (failure != null) throw failure;
                    return null;
                });

        return match == null || !match.isAvailable() || StringUtils.isBlank(match.downloadUrl())
                ? Optional.empty()
                : Optional.of(match.toVersion());
    }

    /**
     * 批量按指纹反查 CurseForge 文件，返回 指纹 → 文件 的映射，用于整合包导出时补全 projectID / fileID。
     */
    public static Map<Long, CurseAddon.LatestFile> matchFingerprints(Collection<Long> fingerprints) throws IOException {
        List<Long> hashes = new ArrayList<>();
        for (Long hash : fingerprints) {
            // Workaround for https://github.com/HMCL-dev/HMCL/issues/4597
            if (hash != 811513880 && hash != 252446230) {
                hashes.add(hash);
            }
        }
        if (hashes.isEmpty()) {
            return Collections.emptyMap();
        }

        Response<FingerprintMatchesResult> response = withApiKey(HttpRequest.POST(PREFIX + "/v1/fingerprints/432"))
                .json(mapOf(pair("fingerprints", hashes)))
                .getJson(new TypeToken<Response<FingerprintMatchesResult>>() {
                }.getType());

        Map<Long, CurseAddon.LatestFile> result = new HashMap<>();
        if (response.data().exactMatches() != null) {
            for (FingerprintMatch match : response.data().exactMatches()) {
                if (match.file() != null) {
                    result.put(match.file().fileFingerprint(), match.file());
                }
            }
        }
        return result;
    }

    @Override
    public RemoteMod getModById(String id) throws IOException {
        CurseAddon addon = RemoteModCache.getOrFetch("cf:mod:" + id, RemoteModCache.TTL_DETAIL,
                CurseAddon.class, () -> {
                    Response<CurseAddon> response = withApiKey(HttpRequest.GET(PREFIX + "/v1/mods/" + id))
                            .getJson(new TypeToken<Response<CurseAddon>>() {
                            }.getType());
                    return response.data;
                });
        return addon.toMod();
    }

    @Override
    public RemoteMod.File getModFile(String modId, String fileId) throws IOException {
        CurseAddon.LatestFile file = RemoteModCache.getOrFetch("cf:file:" + modId + ":" + fileId, RemoteModCache.TTL_PERMANENT,
                CurseAddon.LatestFile.class, () -> {
                    Response<CurseAddon.LatestFile> response = withApiKey(HttpRequest.GET(String.format("%s/v1/mods/%s/files/%s", PREFIX, modId, fileId)))
                            .getJson(new TypeToken<Response<CurseAddon.LatestFile>>() {
                            }.getType());
                    return response.data();
                });
        if (file == null || !file.isAvailable() || StringUtils.isBlank(file.downloadUrl())) {
            throw new FileNotFoundException("CurseForge file is unavailable for third-party distribution: "
                    + modId + "/" + fileId);
        }
        return file.toVersion().file();
    }

    @Override
    public Stream<RemoteMod.Version> getRemoteVersionsById(String id) throws IOException {
        return getRemoteVersionsById(id, null);
    }

    /**
     * Loads one candidate at a time. Transient page failures are retried.
     * The best partial candidate is a last resort, but is not written to the normal cache.
     */
    public Stream<RemoteMod.Version> getRemoteVersionsById(
            String id, @Nullable DownloadProvider downloadProvider) throws IOException {
        final boolean worldVersions = section == SECTION_WORLD;
        final long diagnosticId = WorldSearchDiagnostics.currentOrNewRequestId();
        final long diagnosticStartedNanos = System.nanoTime();
        if (worldVersions) {
            LOG.info("[WORLD_DIAG] versions_begin requestId=" + diagnosticId
                    + " projectId=" + id
                    + " provider=" + WorldSearchDiagnostics.providerName(downloadProvider)
                    + " apiKeyConfigured=" + isAvailable()
                    + " officialApiKeyRejected=" + officialApiKeyRejected);
        }
        List<CurseAddon.LatestFile> files;
        try {
            files = RemoteModCache.getOrFetch("cf:ver:" + id, RemoteModCache.TTL_VERSIONS,
                    JsonUtils.listTypeOf(CurseAddon.LatestFile.class).getType(),
                    () -> {
                        final int pageSize = 50;
                        final int maxResults = 10000;
                        String endpoint = PREFIX + "/v1/mods/" + id + "/files";
                        IOException failure = null;
                        List<CurseAddon.LatestFile> bestPartial = Collections.emptyList();
                        String bestPartialCandidate = null;
                        int bestFailedIndex = 0;
                        List<URL> versionCandidates = getCandidates(endpoint, downloadProvider);
                        if (worldVersions) {
                            LOG.info("[WORLD_DIAG] versions_candidates requestId=" + diagnosticId
                                    + " candidates=" + WorldSearchDiagnostics.candidateList(versionCandidates));
                        }

                        for (URL candidate : versionCandidates) {
                            List<CurseAddon.LatestFile> allFiles = new ArrayList<>();
                            int index = 0;
                            int totalCount = Integer.MAX_VALUE;
                            try {
                                LOG.info("[CF_DIAG] versions_request project=" + id + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate));
                                while (index < totalCount && index < maxResults) {
                                    int currentPageSize = Math.min(pageSize, maxResults - index);
                                    String pageUrl = NetworkUtils.withQuery(candidate.toString(), mapOf(
                                            pair("index", Integer.toString(index)),
                                            pair("pageSize", Integer.toString(currentPageSize))));
                                    Response<List<CurseAddon.LatestFile>> response = fetchVersionPage(
                                            pageUrl, candidate, diagnosticId, worldVersions);
                                    if (worldVersions) {
                                        LOG.info("[WORLD_DIAG] versions_page_success requestId=" + diagnosticId
                                                + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                                + " index=" + index + " requested=" + currentPageSize
                                                + " responseCount=" + (response == null || response.data() == null
                                                ? -1 : response.data().size())
                                                + " totalCount=" + (response == null || response.pagination() == null
                                                ? -1 : response.pagination().totalCount()));
                                    }
                                    if (response == null || response.data() == null) {
                                        throw new IOException("CurseForge returned no file data for project " + id
                                                + " at index " + index);
                                    }
                                    List<CurseAddon.LatestFile> page = response.data();
                                    if (page.isEmpty()) break;
                                    allFiles.addAll(page);
                                    index += page.size();
                                    if (response.pagination() != null) {
                                        totalCount = Math.min(response.pagination().totalCount(), maxResults);
                                    }
                                    if (page.size() < currentPageSize) break;
                                }

                                if (allFiles.isEmpty() && !bestPartial.isEmpty()) {
                                    LOG.warning("[CF_DIAG] versions_candidate_empty project=" + id
                                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate) + "; retaining prior partial candidate");
                                    continue;
                                }
                                LOG.info("[CF_DIAG] versions_candidate_success project=" + id
                                        + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate) + " count=" + allFiles.size() + " complete=true");
                                return allFiles;
                            } catch (IOException e) {
                                if (markOfficialApiKeyRejected(candidate, e)) {
                                    LOG.warning("[CF_DIAG] official_api_key_rejected during versions request; official endpoint disabled for this app session");
                                }
                                if (allFiles.size() > bestPartial.size()) {
                                    bestPartial = new ArrayList<>(allFiles);
                                    bestPartialCandidate = candidate.toString();
                                    bestFailedIndex = index;
                                }
                                LOG.warning("[CF_DIAG] versions_candidate_failed project=" + id
                                        + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                        + " completedFiles=" + allFiles.size()
                                        + " failedIndex=" + index + " error=" + WorldSearchDiagnostics.errorSummary(e));
                                if (worldVersions) {
                                    LOG.log(Level.WARNING, "[WORLD_DIAG] versions_candidate_failed requestId=" + diagnosticId
                                            + " projectId=" + id
                                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                            + " completedFiles=" + allFiles.size()
                                            + " failedIndex=" + index
                                            + " error=" + WorldSearchDiagnostics.errorSummary(e), e);
                                }
                                if (failure == null) failure = new IOException("All CurseForge version-list candidates failed for " + id);
                                failure.addSuppressed(e);
                            }
                        }

                        if (!bestPartial.isEmpty()) {
                            throw new PartialVersionFetchException(id, bestPartialCandidate, bestFailedIndex,
                                    bestPartial, failure);
                        }
                        if (failure != null) throw failure;
                        throw new IOException("No CurseForge version-list URL candidates for " + id);
                    });
        } catch (PartialVersionFetchException e) {
            LOG.log(Level.WARNING, "[CF_DIAG] versions_partial_usable project=" + id
                    + " count=" + e.files.size() + "; partial data was not cached", e);
            files = e.files;
        }

        List<RemoteMod.Version> usableVersions = new ArrayList<>();
        int rejectedNullFile = 0;
        int rejectedUnavailableFile = 0;
        int rejectedInvalidId = 0;
        int rejectedMissingFilename = 0;
        int rejectedMissingDownloadUrl = 0;
        for (CurseAddon.LatestFile file : files) {
            if (file == null) {
                rejectedNullFile++;
            } else if (!file.isAvailable()) {
                rejectedUnavailableFile++;
            } else if (file.id() <= 0) {
                rejectedInvalidId++;
            } else if (file.fileName() == null || file.fileName().isBlank()) {
                rejectedMissingFilename++;
            } else if (StringUtils.isBlank(file.downloadUrl())) {
                rejectedMissingDownloadUrl++;
            } else {
                usableVersions.add(file.toVersion());
            }
        }
        if (worldVersions) {
            LOG.info("[WORLD_DIAG] versions_finished requestId=" + diagnosticId
                    + " projectId=" + id + " rawFiles=" + files.size()
                    + " usableVersions=" + usableVersions.size()
                    + " rejectedNull=" + rejectedNullFile
                    + " rejectedUnavailable=" + rejectedUnavailableFile
                    + " rejectedInvalidId=" + rejectedInvalidId
                    + " rejectedMissingFilename=" + rejectedMissingFilename
                    + " rejectedMissingDownloadUrl=" + rejectedMissingDownloadUrl
                    + " duration=" + WorldSearchDiagnostics.elapsed(diagnosticStartedNanos));
        }
        return usableVersions.stream();
    }

    public List<CurseAddon.Category> getCategoriesImpl() throws IOException {
        return getCategoriesImpl(null);
    }

    /**
     * Load the category tree through the configured official/mirror URL candidates.
     * The API key is attached only to the official CurseForge host by withApiKey().
     */
    public List<CurseAddon.Category> getCategoriesImpl(@Nullable DownloadProvider downloadProvider) throws IOException {
        final boolean worldCategories = section == SECTION_WORLD;
        final long diagnosticId = WorldSearchDiagnostics.currentOrNewRequestId();
        final long diagnosticStartedNanos = System.nanoTime();
        final Long resourceFlowId = ResourceFlowDiagnostics.currentFlowIdOrNull();
        if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] categories_begin flowId=" + resourceFlowId + " source=CurseForge section=" + section + " provider=" + WorldSearchDiagnostics.providerName(downloadProvider));
        if (worldCategories) {
            LOG.info("[WORLD_DIAG] categories_begin requestId=" + diagnosticId
                    + " section=" + section
                    + " provider=" + WorldSearchDiagnostics.providerName(downloadProvider)
                    + " apiKeyConfigured=" + isAvailable()
                    + " officialApiKeyRejected=" + officialApiKeyRejected);
        }
        // 分类几乎不变，长 TTL 缓存；缓存原始扁平列表
        List<CurseAddon.Category> loadedCategories = RemoteModCache.getOrFetch("cf:cat:" + section, RemoteModCache.TTL_CATEGORIES,
                JsonUtils.listTypeOf(CurseAddon.Category.class).getType(),
                () -> {
                    String categoryUrl = NetworkUtils.withQuery(PREFIX + "/v1/categories", mapOf(pair("gameId", "432")));
                    List<URL> candidates = getCandidates(categoryUrl, downloadProvider);
                    if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] categories_candidates flowId=" + resourceFlowId + " source=CurseForge count=" + candidates.size());
                    if (worldCategories) {
                        LOG.info("[WORLD_DIAG] categories_candidates requestId=" + diagnosticId
                                + " candidates=" + WorldSearchDiagnostics.candidateList(candidates));
                    }
                    IOException failure = null;
                    for (URL candidate : candidates) {
                        try {
                            long candidateStarted = System.nanoTime();
                            if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] categories_candidate flowId=" + resourceFlowId + " source=CurseForge url=" + WorldSearchDiagnostics.safeUrl(candidate));
                            HttpRequest categoryRequest = withApiKey(HttpRequest.GET(candidate.toString()));
                            categoryRequest.filter((requestUrl, responseCode) -> {
                                if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] categories_http_status flowId=" + resourceFlowId + " source=CurseForge status=" + responseCode);
                                if (worldCategories) {
                                    LOG.info("[WORLD_DIAG] categories_http_status requestId=" + diagnosticId
                                            + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                            + " httpStatus=" + responseCode);
                                }
                                if (responseCode / 100 != 2) {
                                    throw new ResponseCodeException(requestUrl, responseCode);
                                }
                            });
                            Response<List<CurseAddon.Category>> response = categoryRequest
                                    .getJson(new TypeToken<Response<List<CurseAddon.Category>>>() {
                                    }.getType());
                            if (resourceFlowId != null) LOG.info("[RESOURCE_API_DIAG] categories_success flowId=" + resourceFlowId + " source=CurseForge count=" + (response == null || response.data() == null ? -1 : response.data().size()) + " elapsed=" + ResourceFlowDiagnostics.elapsed(candidateStarted));
                            if (worldCategories) {
                                LOG.info("[WORLD_DIAG] categories_http_success requestId=" + diagnosticId
                                        + " candidate=" + WorldSearchDiagnostics.safeUrl(candidate)
                                        + " rawCategoryCount=" + (response == null || response.data() == null
                                        ? -1 : response.data().size()));
                            }
                            return response.data();
                        } catch (IOException e) {
                            if (resourceFlowId != null) LOG.log(Level.WARNING, "[RESOURCE_API_DIAG] categories_candidate_failed flowId=" + resourceFlowId + " source=CurseForge error=" + ResourceFlowDiagnostics.errorType(e), e);
                            LOG.warning("[WORLD_DIAG] category_candidate_failed section=" + section
                                    + " url=" + WorldSearchDiagnostics.safeUrl(candidate)
                                    + " error=" + WorldSearchDiagnostics.errorSummary(e));
                            if (worldCategories) {
                                LOG.log(Level.WARNING, "[WORLD_DIAG] category_candidate_failed requestId=" + diagnosticId
                                        + " url=" + WorldSearchDiagnostics.safeUrl(candidate)
                                        + " error=" + WorldSearchDiagnostics.errorSummary(e), e);
                            }
                            if (failure == null) {
                                failure = new IOException("All CurseForge category candidates failed for section " + section);
                            }
                            failure.addSuppressed(e);
                        }
                    }
                    if (failure != null) throw failure;
                    throw new IOException("No CurseForge category URL candidates for section " + section);
                });
        if (worldCategories) {
            LOG.info("[WORLD_DIAG] categories_finished requestId=" + diagnosticId
                    + " rawCategoryCount=" + (loadedCategories == null ? -1 : loadedCategories.size())
                    + " duration=" + WorldSearchDiagnostics.elapsed(diagnosticStartedNanos));
        }
        return loadedCategories;
    }

    @Override
    public Stream<RemoteModRepository.Category> getCategories() throws IOException {
        return reorganizeCategories(getCategoriesImpl(), section).stream();
    }

    /** Category loading variant for pages that have access to the configured download provider. */
    public Stream<RemoteModRepository.Category> getCategories(DownloadProvider downloadProvider) throws IOException {
        return reorganizeCategories(getCategoriesImpl(downloadProvider), section).stream();
    }

    // API 返回扁平列表，按 parentCategoryId 递归组装层级树；父项不存在的条目直接丢弃（与旧逻辑一致）
    private List<RemoteModRepository.Category> reorganizeCategories(List<CurseAddon.Category> categories, int rootId) {
        Map<Integer, List<CurseAddon.Category>> childrenMap = new HashMap<>();
        for (CurseAddon.Category category : categories) {
            childrenMap.computeIfAbsent(category.parentCategoryId(), k -> new ArrayList<>()).add(category);
        }

        List<RemoteModRepository.Category> result = new ArrayList<>();
        for (CurseAddon.Category category : childrenMap.getOrDefault(rootId, Collections.emptyList())) {
            result.add(toCategoryTree(category, childrenMap));
        }
        if (rootId == SECTION_WORLD) {
            int orphanParents = 0;
            for (CurseAddon.Category category : categories) {
                if (category.parentCategoryId() != rootId
                        && !childrenMap.containsKey(category.parentCategoryId())) {
                    orphanParents++;
                }
            }
            LOG.info("[WORLD_DIAG] category_tree_build rawCount=" + categories.size()
                    + " rootCount=" + result.size()
                    + " orphanParentCount=" + orphanParents
                    + " rootId=" + rootId);
        }
        return result;
    }

    private RemoteModRepository.Category toCategoryTree(CurseAddon.Category category, Map<Integer, List<CurseAddon.Category>> childrenMap) {
        List<RemoteModRepository.Category> subcategories = new ArrayList<>();
        for (CurseAddon.Category subcategory : childrenMap.getOrDefault(category.id(), Collections.emptyList())) {
            subcategories.add(toCategoryTree(subcategory, childrenMap));
        }
        return new RemoteModRepository.Category(category, Integer.toString(category.id()), subcategories);
    }

    public static final int SECTION_BUKKIT_PLUGIN = 5;
    public static final int SECTION_MOD = 6;
    public static final int SECTION_RESOURCE_PACK = 12;
    public static final int SECTION_WORLD = 17;
    public static final int SECTION_MODPACK = 4471;
    public static final int SECTION_CUSTOMIZATION = 4546;
    public static final int SECTION_ADDONS = 4559; // For Pocket Edition
    public static final int SECTION_UNKNOWN1 = 4944;
    public static final int SECTION_UNKNOWN2 = 4979;
    public static final int SECTION_UNKNOWN3 = 4984;
    public static final int SECTION_SHADER_PACK = 6552;

    public static final CurseForgeRemoteModRepository MODS = new CurseForgeRemoteModRepository(RemoteModRepository.Type.MOD, SECTION_MOD);
    public static final CurseForgeRemoteModRepository MODPACKS = new CurseForgeRemoteModRepository(RemoteModRepository.Type.MODPACK, SECTION_MODPACK);
    public static final CurseForgeRemoteModRepository RESOURCE_PACKS = new CurseForgeRemoteModRepository(RemoteModRepository.Type.RESOURCE_PACK, SECTION_RESOURCE_PACK);
    public static final CurseForgeRemoteModRepository WORLDS = new CurseForgeRemoteModRepository(RemoteModRepository.Type.WORLD, SECTION_WORLD);
    public static final CurseForgeRemoteModRepository CUSTOMIZATIONS = new CurseForgeRemoteModRepository(RemoteModRepository.Type.CUSTOMIZATION, SECTION_CUSTOMIZATION);
    public static final CurseForgeRemoteModRepository SHADER_PACKS = new CurseForgeRemoteModRepository(Type.SHADER_PACK, SECTION_SHADER_PACK);

    public record Pagination(int index, int pageSize, int resultCount, int totalCount) {
    }

    public record Response<T>(T data, Pagination pagination) {
    }

    /**
     * @see <a href="https://docs.curseforge.com/#tocS_FingerprintsMatchesResult">Schema</a>
     */
    private record FingerprintMatchesResult(boolean isCacheBuilt,
                                            List<FingerprintMatch> exactMatches,
                                            List<Long> exactFingerprints) {
    }

    /**
     * @see <a href="https://docs.curseforge.com/#tocS_FingerprintMatch">Schema</a>
     */
    private record FingerprintMatch(int id, CurseAddon.LatestFile file,
                                    List<CurseAddon.LatestFile> latestFiles) {
    }
}
