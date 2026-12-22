package com.tungsten.fcl.ui.download.common;

import android.content.Context;
import android.content.res.ColorStateList;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ListView;

import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.bumptech.glide.Glide;
import com.mio.data.FavoriteManager;
import com.mio.data.favorite.DownloadFavoriteEntity;
import com.mio.util.AndroidUtilKt;
import com.tungsten.fcl.R;
import com.tungsten.fclcore.mod.AddonProjectInfo;
import com.tungsten.fcl.addon.AddonProjectInfoRegistry;
import com.tungsten.fcl.setting.Profile;
import com.tungsten.fcl.setting.Profiles;
import com.tungsten.fcl.ui.UIManager;
import com.tungsten.fcl.ui.download.DownloadUI;
import com.tungsten.fcl.ui.download.favorite.FavoriteActionsKt;
import com.tungsten.fclcore.download.LibraryAnalyzer;
import com.tungsten.fclcore.mod.LocalModFile;
import com.tungsten.fclcore.mod.ModLoaderType;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.mod.curse.CurseAddon;
import com.tungsten.fclcore.mod.curse.CurseForgeRemoteModRepository;
import com.tungsten.fclcore.mod.curse.WorldSearchDiagnostics;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.task.Schedulers;
import com.tungsten.fclcore.task.Task;
import com.tungsten.fclcore.util.SimpleMultimap;
import com.tungsten.fclcore.util.StringUtils;
import com.tungsten.fclcore.util.Logging;
import com.tungsten.fclcore.util.versioning.VersionNumber;
import com.tungsten.fcllibrary.component.theme.ThemeEngine;
import com.tungsten.fcllibrary.component.ui.FCLPage;
import com.tungsten.fcllibrary.component.ui.PageFlows;
import com.tungsten.fcllibrary.component.view.FCLEditText;
import com.tungsten.fcllibrary.component.view.FCLImageButton;
import com.tungsten.fcllibrary.component.view.FCLImageView;
import com.tungsten.fcllibrary.component.view.FCLProgressBar;
import com.tungsten.fcllibrary.component.view.FCLTextView;
import com.tungsten.fcllibrary.util.LocaleUtils;

import org.jetbrains.annotations.Nullable;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.logging.Level;

public class RemoteModInfoPage extends FCLPage implements View.OnClickListener {

    /** Exact cross-platform identity confirmed for the Fair-Play project. */
    private static String getVerifiedModrinthId(String curseForgeId) {
        return "263466".equals(curseForgeId) ? "xaeros-minimap-fair" : null;
    }

    private final RemoteModRepository repository;
    private final RemoteMod addon;
    /** 详情页版本数据实际使用的平台；CurseForge 失败时可切换到 Modrinth。 */
    private final RemoteModRepository fallbackRepository;
    private RemoteMod versionSourceAddon;
    private RemoteModRepository versionSourceRepository;
    private final RemoteModVersionPage.DownloadCallback callback;
    private final DownloadPage page;
    /** 匹配到的 mcmod 本地化条目，无翻译或类型不受支持时为 null */
    private final @Nullable AddonProjectInfo mod;
    /**
     * 本页内容所属的下载模式，创建时固定。
     * 共享下载页的模式可能在别处被切换（如收藏页对齐模式），
     * 而本页的内容与 [callback] 都是创建时按模式确定的——收藏类别、推荐版本、
     * 版本点击行为必须用固定模式判定，否则会与回调（安装目录）不一致，
     * 把模组下到光影包等目录。
     */
    private final int pinnedPageId;
    private final long worldDiagnosticId;
    private final long worldDiagnosticStartedNanos;
    private final long resourceFlowId;
    private final long resourceFlowStartedNanos;

    private SimpleMultimap<String, RemoteMod.Version, List<RemoteMod.Version>> versions;

    private LinearLayout layout;
    private FCLProgressBar progressBar;
    private FCLImageButton retry;
    private ListView versionListView;
    private FCLImageView icon;
    private FCLTextView name;
    private FCLTextView tag;
    private FCLTextView description;
    private FCLTextView mcmod;
    private FCLImageButton website;
    private FCLImageButton favorite;
    private FCLProgressBar screenshotLoading;
    private FCLImageView screenshotRetry;
    private FCLTextView screenshotNoResult;
    private FCLTextView versionEmpty;
    private RecyclerView screenshotView;
    private FCLEditText search;

    private String recommendedVersion;

    /**
     * 原始版本数据（未按游戏版本分类），目录/版本切换后重算推荐版本用
     */
    private List<RemoteMod.Version> allVersions;

    public RemoteModInfoPage(Context context, int id, DownloadPage page, RemoteMod addon, @Nullable RemoteModVersionPage.DownloadCallback callback) {
        super(context, id, R.layout.page_download_addon_info);
        Logging.LOG.info("[MOD_DIAG] detail_open_begin pageId=" + id
                + " project=" + (addon == null ? "<null>" : addon.getSlug())
                + " dataType=" + (addon == null || addon.getData() == null ? "<null>" : addon.getData().getClass().getName()));

        this.page = page;
        this.pinnedPageId = page != null ? page.getPageId() : FCLPage.PAGE_ID_TEMP;
        this.worldDiagnosticId = pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD
                ? WorldSearchDiagnostics.nextRequestId() : -1L;
        this.worldDiagnosticStartedNanos = System.nanoTime();
        this.resourceFlowId = ResourceFlowDiagnostics.flowIdFor(addon);
        this.resourceFlowStartedNanos = System.nanoTime();
        // 详情页必须能在仓库暂时不可用时先完成界面创建，不能在构造阶段因 repository.getType() 空指针而整页空白。
        this.addon = addon;
        this.repository = page != null && addon != null ? page.repositoryFor(addon) : null;
        this.fallbackRepository = page != null && addon != null ? page.fallbackRepositoryFor(addon) : null;
        this.versionSourceAddon = addon;
        this.versionSourceRepository = this.repository;
        Logging.LOG.info("[RESOURCE_FLOW_DIAG] detail_open flowId=" + resourceFlowId + " project=" + (addon == null ? "<null>" : addon.getSlug()) + " pageMode=" + pinnedPageId + " repository=" + (repository == null ? "<null>" : repository.getClass().getSimpleName()));
        Logging.LOG.info("[MOD_DIAG] detail_route project=" + (addon == null ? "<null>" : addon.getSlug())
                + " repository=" + (repository == null ? "<null>" : repository.getClass().getName())
                + " pageMode=" + pinnedPageId);
        AddonProjectInfoRegistry<?> registry = repository != null
                ? AddonProjectInfoRegistry.getByAddonType(repository.getType()) : null;
        this.mod = registry != null && addon != null && addon.getData() instanceof CurseAddon
                ? registry.getInfoByCurseForgeId(addon.getModID()) : null;
        this.callback = callback;
        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
            Logging.LOG.info("[WORLD_DIAG] detail_route requestId=" + worldDiagnosticId
                    + " projectId=" + (addon == null ? "<null>" : addon.getModID())
                    + " dataType=" + (addon == null || addon.getData() == null
                    ? "<null>" : addon.getData().getClass().getSimpleName())
                    + " repository=" + (repository == null ? "null" : repository.getClass().getSimpleName())
                    + " fallbackRepository=" + (fallbackRepository == null ? "null" : fallbackRepository.getClass().getSimpleName())
                    + " downloadCallbackPresent=" + (callback != null)
                    + " elapsedSinceDetailOpen=" + WorldSearchDiagnostics.elapsed(worldDiagnosticStartedNanos));
        }

        try {
            create();
            Logging.LOG.info("[MOD_DIAG] detail_view_created project=" + (addon == null ? "<null>" : addon.getSlug()));
        } catch (RuntimeException | Error e) {
            Logging.LOG.log(Level.SEVERE, "[MOD_DIAG] detail_view_create_failed project="
                    + (addon == null ? "<null>" : addon.getSlug()), e);
            throw e;
        }

        // 详情基础信息与网络加载分离：仓库/API 出错时仍显示项目名称和页面结构。
        if (addon == null) {
            name.setText("");
            description.setText("");
            tag.setText("");
            mcmod.setVisibility(View.GONE);
            setFailed();
            setScreenshotFailed();
            return;
        }
        icon.setImageDrawable(null);
        Glide.with(getContext()).load(addon.getIconUrl()).into(icon);
        mcmod.setVisibility(mod != null && mod.mcmodUrl() != null ? View.VISIBLE : View.GONE);
        String title = mod != null && LocaleUtils.isChinese(getContext()) && mod.displayName() != null
                ? mod.displayName() : addon.getTitle();
        name.setText(title == null ? "" : title);
        String detailDescription = addon.getDescription();
        description.setText(detailDescription == null ? "" : detailDescription);
        List<String> rawCategories = addon.getCategories();
        List<String> categories = rawCategories == null ? Collections.emptyList()
                : rawCategories.stream().filter(it -> it != null && !it.trim().isEmpty())
                .map(it -> page != null ? page.getLocalizedCategory(addon, it) : it)
                .filter(it -> it != null && !it.trim().isEmpty()).collect(Collectors.toList());
        StringBuilder stringBuilder = new StringBuilder();
        categories.forEach(it -> stringBuilder.append(it).append("   "));
        String tagText = StringUtils.removeSuffix(stringBuilder.toString(), "   ");
        String sourceLabel = page != null ? page.getSourceLabel(addon) : "";
        this.tag.setText(sourceLabel.isEmpty() ? tagText : sourceLabel + " · " + tagText);

        loadModVersions();
        loadScreenshots();
    }

    public void create() {
        layout = findViewById(R.id.layout);
        progressBar = findViewById(R.id.progress);
        retry = findViewById(R.id.retry);

        versionListView = findViewById(R.id.version_list);
        versionEmpty = findViewById(R.id.version_empty);
        icon = findViewById(R.id.icon);
        name = findViewById(R.id.name);
        tag = findViewById(R.id.tag);
        description = findViewById(R.id.description);
        mcmod = findViewById(R.id.mcmod);
        website = findViewById(R.id.website);
        favorite = findViewById(R.id.favorite);
        screenshotView = findViewById(R.id.screenshot_recyclerView);
        screenshotLoading = findViewById(R.id.screenshot_loading);
        screenshotRetry = findViewById(R.id.screenshot_retry);
        screenshotNoResult = findViewById(R.id.screenshot_no_result);
        search = findViewById(R.id.search);

        retry.setOnClickListener(this);
        versionEmpty.setOnClickListener(this);
        mcmod.setOnClickListener(this);
        website.setOnClickListener(this);
        favorite.setOnClickListener(this);
        refreshFavoriteIcon();

        ThemeEngine.getInstance().registerEvent(versionListView, () -> versionListView.setBackgroundTintList(new ColorStateList(new int[][]{{}}, new int[]{ThemeEngine.getInstance().getTheme().getLtColor()})));

        search.stringProperty().addListener(observable -> loadGameVersions());

        // 推荐版本/版本分组依赖选中目录与版本：observe 相关状态流，attach 重放 + 变化自动重算
        // （取代 DownloadUI 重新可见时的补偿调用）；收藏星形跟随收藏表变化自动校准
        PageFlows.observe(this, Profiles.getSelectedVersionFlow(), v -> reloadVersions());
        PageFlows.observe(this, Profiles.getSelectedProfileFlow(), p -> reloadVersions());
        PageFlows.observe(this, FavoriteManager.getFavorites(), f -> refreshFavoriteIcon());
    }

    private void loadGameVersions() {
        long uiStarted = System.nanoTime();
        String unknownVersion = getContext().getString(R.string.message_unknown);
        List<String> list = versions.keys().stream()
                .sorted((left, right) -> {
                    if (left.equals(unknownVersion)) return right.equals(unknownVersion) ? 0 : 1;
                    if (right.equals(unknownVersion)) return -1;
                    return VersionNumber.compare(left, right);
                })
                .filter(it -> it.contains(Optional.ofNullable(search.getStringValue()).orElse("")))
                .collect(Collectors.toList());
        if (list.contains(recommendedVersion)) {
            list.remove(recommendedVersion);
            list.add(0, recommendedVersion);
        }
        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
            Logging.LOG.info("[WORLD_DIAG] detail_game_version_groups requestId=" + worldDiagnosticId
                    + " totalGroups=" + versions.keys().size()
                    + " visibleGroups=" + list.size()
                    + " recommendedVersionPresent=" + (recommendedVersion != null));
        }
        Logging.LOG.info("[RESOURCE_FLOW_DIAG] version_groups flowId=" + resourceFlowId + " totalVersions=" + (allVersions == null ? -1 : allVersions.size()) + " totalGroups=" + versions.keys().size() + " visibleGroups=" + list.size() + " searchFilterLength=" + Optional.ofNullable(search.getStringValue()).orElse("").length() + " elapsed=" + ResourceFlowDiagnostics.elapsed(uiStarted));
        ModGameVersionAdapter adapter = new ModGameVersionAdapter(getContext(), list, v -> {
            Logging.LOG.info("[RESOURCE_FLOW_DIAG] version_group_selected flowId=" + resourceFlowId + " gameVersion=" + v + " versionCount=" + versions.get(v).size());
            if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                Logging.LOG.info("[WORLD_DIAG] detail_version_selected requestId=" + worldDiagnosticId
                        + " gameVersion=" + v
                        + " versionCount=" + versions.get(v).size()
                        + " callbackPresent=" + (callback != null));
            }
            RemoteModVersionPage page = new RemoteModVersionPage(getContext(), FCLPage.PAGE_ID_TEMP, new ArrayList<>(versions.get(v)), callback, RemoteModInfoPage.this.page, pinnedPageId);
            UIManager.getInstance().getDownloadUI().showTempPage(page);
        });
        versionListView.setAdapter(adapter);
        Logging.LOG.info("[RESOURCE_FLOW_DIAG] version_groups_rendered flowId=" + resourceFlowId + " adapterCount=" + adapter.getCount() + " viewVisibility=" + versionListView.getVisibility() + " emptyVisibility=" + versionEmpty.getVisibility() + " elapsed=" + ResourceFlowDiagnostics.elapsed(uiStarted));
    }

    private void loadModVersions() {
        versionEmpty.setText(R.string.mod_versions_empty);
        versionEmpty.setVisibility(View.GONE);
        versionListView.setVisibility(View.VISIBLE);
        setLoading(true);
        Logging.LOG.info("[RESOURCE_FLOW_DIAG] versions_begin flowId=" + resourceFlowId + " project=" + (addon == null ? "<null>" : addon.getSlug()) + " elapsedSinceDetail=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
        Logging.LOG.info("[MOD_DIAG] versions_load_begin project=" + (addon == null ? "<null>" : addon.getSlug())
                + " dataType=" + (addon == null || addon.getData() == null ? "<null>" : addon.getData().getClass().getName())
                + " repository=" + (repository == null ? "<null>" : repository.getClass().getName()));
        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
            Logging.LOG.info("[WORLD_DIAG] detail_versions_begin requestId=" + worldDiagnosticId
                    + " projectId=" + addon.getModID()
                    + " repository=" + (repository == null ? "null" : repository.getClass().getSimpleName())
                    + " directCurseForgeRepository=" + (repository instanceof CurseForgeRemoteModRepository)
                    + " versionQueryProvider="
                    + WorldSearchDiagnostics.providerName(page.getSearchDownloadProviderForRemoteVersions())
                    + " downloadCallbackPresent=" + (callback != null));
        }

        if (addon == null || addon.getData() == null || repository == null) {
            Logging.LOG.warning("[MOD_DIAG] versions_load_skipped_missing_project_data");
            setFailed();
            return;
        }

        Task.supplyAsync(() -> {
            ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
            try {
                return loadVersionsWithFallback();
            } finally {
                ResourceFlowDiagnostics.clearFlowId();
            }
        }).whenComplete(Schedulers.androidUIThread(), (result, exception) -> {
                    setLoading(false);
                    if (exception == null && result != null) {
                        ResourceFlowDiagnostics.associateAll(result, resourceFlowId);
                        Logging.LOG.info("[RESOURCE_FLOW_DIAG] versions_success flowId=" + resourceFlowId + " project=" + addon.getSlug() + " count=" + result.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
                        Logging.LOG.info("[MOD_DIAG] versions_load_success project=" + addon.getSlug()
                                + " count=" + result.size());
                        this.allVersions = result;
                        reloadVersions();
                        Logging.LOG.info("[RESOURCE_FLOW_DIAG] versions_rendered flowId=" + resourceFlowId + " versionGroups=" + (versions == null ? -1 : versions.keys().size()) + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
                        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                            long versionsWithoutGameTags = result.stream()
                                    .filter(version -> version.gameVersions() == null || version.gameVersions().isEmpty())
                                    .count();
                            Logging.LOG.info("[WORLD_DIAG] detail_versions_materialized requestId=" + worldDiagnosticId
                                    + " rawVersionCount=" + result.size()
                                    + " versionsWithoutGameVersionTags=" + versionsWithoutGameTags
                                    + " resultingGameVersionGroups=" + (versions == null ? -1 : versions.keys().size())
                                    + " duration=" + WorldSearchDiagnostics.elapsed(worldDiagnosticStartedNanos));
                        }
                        boolean empty = result.isEmpty();
                        versionListView.setVisibility(empty ? View.GONE : View.VISIBLE);
                        versionEmpty.setVisibility(empty ? View.VISIBLE : View.GONE);
                        Logging.LOG.info("[RESOURCE_FLOW_DIAG] versions_visibility flowId=" + resourceFlowId + " empty=" + empty + " listVisibility=" + versionListView.getVisibility() + " emptyVisibility=" + versionEmpty.getVisibility());
                        checkInstalled();
                    } else {
                        Logging.LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] versions_failed flowId=" + resourceFlowId + " project=" + addon.getSlug() + " resultNull=" + (result == null) + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos), exception);
                        Logging.LOG.log(Level.WARNING, "[MOD_DIAG] versions_load_failed project="
                                + addon.getSlug() + " resultNull=" + (result == null), exception);
                        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                            Logging.LOG.log(Level.WARNING, "[WORLD_DIAG] detail_versions_failed requestId="
                                    + worldDiagnosticId + " error="
                                    + WorldSearchDiagnostics.errorSummary(exception), exception);
                        }
                        setFailed();
                    }
                }).start();
    }

    /**
     * 先请求项目原始来源；CurseForge 版本 API 失败时，仅使用 mod.csv 中明确记录的
     * Modrinth ID 进行跨平台回退。没有可靠映射时保留原始错误，不根据 slug 猜测。
     */
    private List<RemoteMod.Version> loadVersionsWithFallback() throws IOException {
        boolean worldMode = pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD;
        if (worldMode) {
            WorldSearchDiagnostics.bindRequestId(worldDiagnosticId);
        }
        try {
        try {
            List<RemoteMod.Version> primaryVersions;
            if (worldMode && repository instanceof CurseForgeRemoteModRepository curseForgeRepository) {
                // World results use the direct CurseForge repository (unlike the localized mod wrapper).
                // Pass the same provider used by normal detail pages, otherwise a missing API key removes
                // the official host and leaves no mirror candidate at all.
                Logging.LOG.info("[WORLD_DIAG] detail_versions_provider_route requestId=" + worldDiagnosticId
                        + " projectId=" + addon.getModID()
                        + " provider=" + WorldSearchDiagnostics.providerName(page.getSearchDownloadProviderForRemoteVersions()));
                primaryVersions = curseForgeRepository
                        .getRemoteVersionsById(addon.getModID(), page.getSearchDownloadProviderForRemoteVersions())
                        .collect(Collectors.toList());
            } else {
                primaryVersions = addon.getData().loadVersions(repository)
                        .collect(Collectors.toList());
            }
            if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                Logging.LOG.info("[WORLD_DIAG] detail_versions_repository_return requestId=" + worldDiagnosticId
                        + " projectId=" + addon.getModID()
                        + " versionCount=" + primaryVersions.size()
                        + " duration=" + WorldSearchDiagnostics.elapsed(worldDiagnosticStartedNanos));
            }
            return primaryVersions;
        } catch (IOException primaryFailure) {
            if (fallbackRepository == null) {
                throw primaryFailure;
            }

            String modrinthId = mod == null ? null : mod.modrinthId();
            if (StringUtils.isBlank(modrinthId)) {
                modrinthId = getVerifiedModrinthId(addon.getModID());
            }
            if (StringUtils.isBlank(modrinthId)) {
                Logging.LOG.warning("[MOD_DIAG] versions_fallback_skipped_no_verified_mapping project="
                        + addon.getSlug());
                throw primaryFailure;
            }

            Logging.LOG.log(Level.WARNING, "[MOD_DIAG] versions_primary_source_failed; trying curated Modrinth mapping"
                    + " curseforgeProject=" + addon.getSlug() + " modrinthProject=" + modrinthId, primaryFailure);
            try {
                RemoteMod fallbackAddon = fallbackRepository.getModById(modrinthId);
                if (fallbackAddon == null || fallbackAddon.getData() == null) {
                    throw new IOException("Modrinth fallback returned no project for mapped ID " + modrinthId);
                }
                List<RemoteMod.Version> result = fallbackAddon.getData()
                        .loadVersions(fallbackRepository).collect(Collectors.toList());
                versionSourceAddon = fallbackAddon;
                versionSourceRepository = fallbackRepository;
                Logging.LOG.info("[MOD_DIAG] versions_fallback_success curseforgeProject=" + addon.getSlug()
                        + " modrinthProject=" + modrinthId + " source=Modrinth count=" + result.size());
                return result;
            } catch (IOException fallbackFailure) {
                fallbackFailure.addSuppressed(primaryFailure);
                throw fallbackFailure;
            }
        }
        } finally {
            if (worldMode) {
                WorldSearchDiagnostics.clearRequestId();
            }
        }
    }

    /**
     * 按当前选中的目录/版本重算推荐版本并刷新版本列表.
     * 由选中版本/Profile 状态流的 observe 驱动（attach 重放当前值，变化时自动重算），
     * 首次版本数据加载完成后也会调用一次。
     */
    public void reloadVersions() {
        if (allVersions == null) return;
        recommendedVersion = null;
        this.versions = sortVersions(allVersions);
        loadGameVersions();
    }

    private void loadScreenshots() {
        setScreenshotLoading(true);
        if (addon == null || addon.getData() == null || repository == null) {
            setScreenshotFailed();
            return;
        }

        final long screenshotStartedNanos = System.nanoTime();
        Logging.LOG.info("[RESOURCE_FLOW_DIAG] screenshots_begin flowId=" + resourceFlowId + " project=" + addon.getSlug());
        Logging.LOG.info("[MOD_DIAG] screenshots_load_begin project=" + addon.getSlug());
        Task.supplyAsync(() -> {
            ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
            try {
                return addon.getData().loadScreenshots(repository);
            } finally {
                ResourceFlowDiagnostics.clearFlowId();
            }
        }).whenComplete(Schedulers.androidUIThread(), ((result, exception) -> {
            setScreenshotLoading(false);
            if (exception != null) {
                Logging.LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] screenshots_failed flowId=" + resourceFlowId + " elapsed=" + ResourceFlowDiagnostics.elapsed(screenshotStartedNanos), exception);
                Logging.LOG.log(Level.WARNING, "[MOD_DIAG] screenshots_load_failed project=" + addon.getSlug(), exception);
            } else {
                Logging.LOG.info("[RESOURCE_FLOW_DIAG] screenshots_success flowId=" + resourceFlowId + " count=" + (result == null ? -1 : result.size()) + " elapsed=" + ResourceFlowDiagnostics.elapsed(screenshotStartedNanos));
                Logging.LOG.info("[MOD_DIAG] screenshots_load_success project=" + addon.getSlug()
                        + " count=" + (result == null ? -1 : result.size()));
            }
            if (exception == null && result != null) {
                if (result.isEmpty()) {
                    screenshotNoResult.setVisibility(View.VISIBLE);
                } else {
                    RemoteModScreenshotAdapter adapter = new RemoteModScreenshotAdapter(getContext(), result);
                    screenshotView.setLayoutManager(new LinearLayoutManager(getContext()));
                    screenshotView.setAdapter(adapter);
                }
            } else {
                setScreenshotFailed();
            }
        })).start();
    }

    private void checkInstalled() {
        Task.supplyAsync(() -> {
            RemoteMod sourceAddon = versionSourceAddon != null ? versionSourceAddon : addon;
            RemoteModRepository sourceRepository = versionSourceRepository != null ? versionSourceRepository : repository;
            String remoteName = sourceAddon.getTitle().replace(" ", "").toLowerCase();
            List<LocalModFile> modFiles = Profiles.getSelectedProfile().getRepository().getModManager(Profiles.getSelectedVersion()).getMods().parallelStream().filter(localModFile -> {
                String localName = localModFile.getName().replace(" ", "").toLowerCase();
                return remoteName.contains(localName);
            }).collect(Collectors.toList());
            for (LocalModFile localModFile : modFiles) {
                try {
                    Optional<RemoteMod.Version> remoteVersion = sourceRepository.getRemoteVersionByLocalFile(localModFile, localModFile.getFile());
                    if (remoteVersion.isPresent()) {
                        String modId = remoteVersion.get().modid();
                        if (sourceAddon.getModID().equals(modId)) {
                            return remoteVersion.get();
                        }
                    }
                } catch (Throwable ignore) {
                }
            }
            return null;
        }).whenComplete(Schedulers.androidUIThread(), (result, exception) -> {
            if (exception == null && result != null) {
                name.setText(String.format("[%s] %s", getContext().getString(R.string.installed), name.getText()));
            }
        }).start();
    }

    private SimpleMultimap<String, RemoteMod.Version, List<RemoteMod.Version>> sortVersions(List<RemoteMod.Version> versions) {
        SimpleMultimap<String, RemoteMod.Version, List<RemoteMod.Version>> classifiedVersions
                = new SimpleMultimap<>(HashMap::new, ArrayList::new);
        String unknownVersion = getContext().getString(R.string.message_unknown);
        for (RemoteMod.Version version : versions) {
            List<String> gameVersions = version.gameVersions();
            if (gameVersions == null || gameVersions.isEmpty()) {
                // Keep provider entries visible without claiming compatibility with a specific game version.
                classifiedVersions.put(unknownVersion, version);
                continue;
            }
            for (String gameVersion : gameVersions) {
                if (gameVersion != null && !gameVersion.isBlank()) {
                    classifiedVersions.put(gameVersion, version);
                }
            }
        }

        for (String gameVersion : classifiedVersions.keys()) {
            List<RemoteMod.Version> versionList = classifiedVersions.get(gameVersion);
            versionList.sort(Comparator.comparing(RemoteMod.Version::datePublished,
                    Comparator.nullsLast(Comparator.reverseOrder())));
        }
        if (pinnedPageId != DownloadUI.PAGE_ID_DOWNLOAD_MODPACK) {
            Profile profile = Profiles.getSelectedProfile();
            if (profile.getSelectedVersion() != null) {
                LibraryAnalyzer analyzer = LibraryAnalyzer.analyze(profile.getRepository().getResolvedPreservingPatchesVersion(profile.getSelectedVersion()), profile.getSelectedVersion());
                Set<ModLoaderType> modLoaders = analyzer.getModLoaders();
                String mcv = analyzer.getVersion(LibraryAnalyzer.LibraryType.MINECRAFT).orElse("");

                if (classifiedVersions.keys().contains(mcv)) {
                    classifiedVersions.get(mcv).stream().filter(v -> {
                        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_MOD) {
                            List<ModLoaderType> versionLoaders = v.loaders();
                            if (versionLoaders == null) return false;
                            for (ModLoaderType loader : versionLoaders) {
                                if (modLoaders.contains(loader)) {
                                    recommendedVersion = getContext().getString(R.string.recommend_version) + ": " + mcv + " " + loader.name();
                                    return true;
                                }
                            }
                        } else {
                            recommendedVersion = getContext().getString(R.string.recommend_version) + ": " + mcv;
                            return true;
                        }
                        return false;
                    }).forEach(v -> classifiedVersions.put(recommendedVersion, v));
                }
            }
        }
        return classifiedVersions;
    }

    public void setLoading(boolean loading) {
        Schedulers.androidUIThread().execute(() -> {
            progressBar.setVisibility(loading ? View.VISIBLE : View.GONE);
            // Keep project metadata visible while only the version list is loading.
            layout.setVisibility(View.VISIBLE);
            if (loading) {
                retry.setVisibility(View.GONE);
            }
        });
    }

    public void setFailed() {
        Schedulers.androidUIThread().execute(() -> {
            progressBar.setVisibility(View.GONE);
            // A version API failure must not hide the entire project detail page.
            layout.setVisibility(View.VISIBLE);
            versionListView.setVisibility(View.GONE);
            versionEmpty.setText(R.string.download_failed_refresh);
            versionEmpty.setVisibility(View.VISIBLE);
            retry.setVisibility(View.GONE);
        });
    }

    private void setScreenshotLoading(boolean loading) {
        Schedulers.androidUIThread().execute(() -> {
            screenshotLoading.setVisibility(loading ? View.VISIBLE : View.GONE);
            if (loading) {
                screenshotRetry.setVisibility(View.GONE);
            }
        });
    }

    private void setScreenshotFailed() {
        Schedulers.androidUIThread().execute(() -> {
            screenshotRetry.setVisibility(View.VISIBLE);
            screenshotLoading.setVisibility(View.GONE);
        });
    }


    @Override
    public void onClick(View v) {
        if (v == retry || v == versionEmpty) {
            loadModVersions();
        }
        if (v == mcmod) {
            String url = mod != null ? mod.mcmodUrl() : null;
            if (url != null) {
                AndroidUtilKt.openLink(getContext(), url);
            }
        }
        if (v == website && StringUtils.isNotBlank(addon.getPageUrl())) {
            AndroidUtilKt.openLink(getContext(), addon.getPageUrl());
        }
        if (v == screenshotRetry) {
            loadScreenshots();
        }
        if (v == favorite) {
            // 收藏状态实际变更后（协程内）再刷新星形图标
            DownloadFavoriteEntity entity = FavoriteManager.fromRemoteMod(addon, favoriteType());
            FavoriteActionsKt.handleFavoriteClick(getContext(), entity, () -> {
                FavoriteActionsKt.bindFavoriteIcon(favorite, entity.getId());
                return kotlin.Unit.INSTANCE;
            });
        }
    }

    /** 详情页收藏实体对应的资源类别：按本页固定模式判定（与下载回调的安装目录保持一致） */
    private RemoteModRepository.Type favoriteType() {
        switch (pinnedPageId) {
            case DownloadUI.PAGE_ID_DOWNLOAD_MODPACK:
                return RemoteModRepository.Type.MODPACK;
            case DownloadUI.PAGE_ID_DOWNLOAD_RESOURCE_PACK:
                return RemoteModRepository.Type.RESOURCE_PACK;
            case DownloadUI.PAGE_ID_DOWNLOAD_SHADER_PACK:
                return RemoteModRepository.Type.SHADER_PACK;
            case DownloadUI.PAGE_ID_DOWNLOAD_WORLD:
                return RemoteModRepository.Type.WORLD;
            default:
                return RemoteModRepository.Type.MOD;
        }
    }

    private void refreshFavoriteIcon() {
        if (addon == null || favorite == null) return;
        DownloadFavoriteEntity entity = FavoriteManager.fromRemoteMod(addon, favoriteType());
        FavoriteActionsKt.bindFavoriteIcon(favorite, entity.getId());
    }
}
