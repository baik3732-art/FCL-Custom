package com.tungsten.fcl.ui.download.common;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_MOD;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_MODPACK;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_RESOURCE_PACK;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_SHADER_PACK;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_WORLD;
import static com.tungsten.fclcore.util.Logging.LOG;
import android.app.Activity;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.VpnService;
import android.widget.TextView;
import androidx.appcompat.app.AlertDialog;
import com.tungsten.fcl.ai.ChatGPTProxyManager;
import com.tungsten.fcl.ai.ChatGPTProxyService;
import com.tungsten.fcl.activity.ChatGPTActivity;
import com.tungsten.fcl.terracotta.Terracotta;
import com.tungsten.fcl.terracotta.TerracottaVPNService;
import com.tungsten.fcllibrary.component.FCLActivity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.ScrollView;
import android.widget.Toast;
import androidx.appcompat.widget.LinearLayoutCompat;
import androidx.lifecycle.ViewModelProvider;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;
import com.tungsten.fcl.R;
import com.tungsten.fcl.activity.WebActivity;
import com.tungsten.fcl.addon.AddonProjectInfoRegistry;
import com.tungsten.fcl.databinding.PageDownloadBinding;
import com.tungsten.fcl.game.LocalizedRemoteModRepository;
import com.tungsten.fcl.setting.DownloadProviders;
import com.tungsten.fcl.setting.Profile;
import com.tungsten.fcl.setting.Profiles;
import com.tungsten.fcl.ui.UIManager;
import com.tungsten.fcl.ui.download.TranslationDialog;
import com.tungsten.fcl.ui.version.Versions;
import com.mio.download.DownloadManager;
import com.mio.data.ModsChanged;
import com.mio.util.AndroidUtilKt;
import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.fakefx.beans.InvalidationListener;
import com.tungsten.fclcore.fakefx.beans.property.BooleanProperty;
import com.tungsten.fclcore.fakefx.beans.property.IntegerProperty;
import com.tungsten.fclcore.fakefx.beans.property.ListProperty;
import com.tungsten.fclcore.fakefx.beans.property.ObjectProperty;
import com.tungsten.fclcore.fakefx.beans.property.SimpleBooleanProperty;
import com.tungsten.fclcore.fakefx.beans.property.SimpleIntegerProperty;
import com.tungsten.fclcore.fakefx.beans.property.SimpleListProperty;
import com.tungsten.fclcore.fakefx.beans.property.SimpleObjectProperty;
import com.tungsten.fclcore.fakefx.beans.property.SimpleStringProperty;
import com.tungsten.fclcore.fakefx.beans.property.StringProperty;
import com.tungsten.fclcore.fakefx.collections.FXCollections;
import com.tungsten.fclcore.mod.ModLoaderType;
import com.tungsten.fclcore.mod.ModProjectInfo;
import com.tungsten.fclcore.mod.ModDependenciesResolver;
import com.tungsten.fclcore.mod.ModManager;
import com.tungsten.fclcore.mod.LocalModFile;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.mod.curse.CurseAddon;
import com.tungsten.fclcore.mod.curse.CurseForgeRemoteModRepository;
import com.tungsten.fclcore.mod.curse.WorldSearchDiagnostics;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;
import com.tungsten.fclcore.mod.mcmod.McModSearchClient;
import com.tungsten.fclcore.task.FileDownloadTask;
import com.tungsten.fclcore.task.Schedulers;
import com.tungsten.fclcore.task.Task;
import com.tungsten.fclcore.task.TaskExecutor;
import com.tungsten.fclcore.util.Lang;
import com.tungsten.fclcore.util.Logging;
import com.tungsten.fclcore.util.StringUtils;
import com.tungsten.fclcore.util.io.NetworkUtils;
import com.tungsten.fcllibrary.component.dialog.EditDialog;
import com.tungsten.fcllibrary.component.dialog.FCLAlertDialog;
import com.tungsten.fcllibrary.component.theme.ThemeEngine;
import com.tungsten.fcllibrary.component.ui.FCLPage;
import com.tungsten.fcllibrary.component.view.FCLButton;
import com.tungsten.fcllibrary.component.view.FCLEditText;
import com.tungsten.fcllibrary.component.view.FCLImageButton;
import com.tungsten.fcllibrary.component.view.FCLProgressBar;
import com.tungsten.fcllibrary.component.view.FCLSpinner;
import com.tungsten.fcllibrary.component.view.FCLTextView;
import com.tungsten.fcllibrary.util.LocaleUtils;
import org.jetbrains.annotations.Nullable;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.logging.Level;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import kotlin.Unit;
/**
 * 下载页：5 个下载模式（Mod/整合包/资源包/世界/光影）共享同一个页面实例，
 * 通过 {@link #switchType(int)} 切换 repository、下载回调与特有控件，
 * 各模式的搜索状态由 ViewModel 按页面 id 保存，切回时直接恢复。
 * 下载源支持聚合（Modrinth 优先，CurseForge 超时兜底）或单源检索。
 */
public class DownloadPage extends FCLPage implements View.OnClickListener {
    private static final int SEARCH_PAGE_SIZE = 30;
    private int pageId = PAGE_ID_DOWNLOAD_MOD;
    /** switchType 是否执行过：新建实例的 pageId 字段默认值（MOD 模式）不代表已完成初始化，仓库/回调仍为 null */
    private boolean typeInitialized;
    protected RemoteModRepository repository;
    /** 聚合搜索使用的两个固定源仓库（仅本地化模式构建） */
    private LocalizedRepository aggregateCurseRepository;
    private LocalizedRepository aggregateModrinthRepository;
    private RemoteModVersionPage.DownloadCallback callback;
    private final IntegerProperty pageOffset = new SimpleIntegerProperty(0);
    private final IntegerProperty pageCount = new SimpleIntegerProperty(-1);
    protected final BooleanProperty supportChinese = new SimpleBooleanProperty();
    protected final ListProperty<String> downloadSources = new SimpleListProperty<>(this, "downloadSources", FXCollections.observableArrayList());
    protected final StringProperty downloadSource = new SimpleStringProperty();
    private final StringProperty gameVersion = new SimpleStringProperty(this, "gameVersion", "");
    private final ObjectProperty<Object> category = new SimpleObjectProperty<>(this, "category", null);
    private final ObjectProperty<RemoteModRepository.SortType> sortType = new SimpleObjectProperty<>(this, "sortType", RemoteModRepository.SortType.POPULARITY);
    private TaskExecutor executor;
    private Runnable retrySearch;
    private RemoteModListAdapter adapter;
    private ScrollView searchLayout;
    private LinearLayoutCompat searchExtraPanel;
    private FCLButton filterToggle;
    private FCLButton searchHeaderToggle;
    private int searchHeaderExpandedHeight;
    private int searchHeaderCollapsedHeight;
    private int searchHeaderLastAppliedHeight;
    private boolean searchHeaderExpanded = true;
    private FCLEditText nameEditText;
    private FCLTextView sourceText;
    private FCLSpinner<String> sourceSpinner;
    private FCLSpinner<String> gameVersionSpinner;
    private FCLSpinner<String> categorySpinner;
    /** 分类数据（与 spinner 显示的本地化文本按下标对应）：本地化模式为 DownloadCategory，世界模式为 CategoryIndented */
    private final ArrayList<Object> categoryData = new ArrayList<>();
    private FCLSpinner<String> sortSpinner;
    private final ArrayList<String> versionList = new ArrayList<>();
    private FCLButton search;
    private FCLButton aiSearch;
    private View chatgptPanel;
    private FCLButton chatgptEntry;
    private FCLButton chatgptConnect;
    private FCLButton chatgptDisconnect;
    private TextView chatgptNodeStatus;
    private FCLButton installModpack;
    private FCLButton translate;
    private LinearLayoutCompat listLayout;
    private FCLTextView page;
    private FCLButton next;
    private FCLButton previous;
    private FCLButton first;
    private FCLButton last;
    private RecyclerView recyclerView;
    private FCLProgressBar progressBar;
    private FCLImageButton retry;
    protected PageDownloadBinding binding;
    protected ModLoaderType selectedModLoader;
    private final DownloadProvider downloadProvider;
    /** Official-first search provider with automatic MCIM fallback. */
    private final DownloadProvider automaticSearchDownloadProvider = new com.tungsten.fclcore.download.MirrorSearchDownloadProvider();
    /**
     * 搜索状态（挂 Activity 的 ViewModel，模式切换与页面重建后恢复）
     */
    protected DownloadSearchViewModel.State searchState;
    /**
     * 下载源变化时重置页码并重新搜索（分类为统一静态表，随源切换无需刷新）
     */
    private final InvalidationListener sourceListener = observable -> {
        pageOffset.set(0);
        search();
    };
    public DownloadPage(Context context) {
        super(context, FCLPage.PAGE_ID_TEMP, R.layout.page_download);
        this.downloadProvider = DownloadProviders.getDownloadProvider();
        create();
    }
    public int getPageId() {
        return pageId;
    }
    /** 当前在途搜索任务；新创建的实例恒为 null，供回归测试区分"等待在途"与"重新发起搜索" */
    public TaskExecutor getExecutor() {
        return executor;
    }
    /**
     * 页面当前是否已就绪于指定模式（switchType 至少执行过一次且 pageId 一致）。
     * 收藏页等外部入口跳转详情前据此判断是否需要先 switchType：
     * 仅比较 pageId 会漏掉从未初始化的新实例（pageId 默认值恰为 MOD 模式），
     * 此时 repository/callback 为 null，详情页构造即失败
     */
    public boolean isTypeReady(int pageId) {
        return typeInitialized && this.pageId == pageId;
    }
    /**
     * 切换到指定下载模式：更新数据源、下载回调与特有控件，
     * 从 ViewModel 恢复该模式的搜索状态（有结果则不重新搜索）。
     */
    public void switchType(int pageId) {
        this.pageId = pageId;
        // 按模式获取搜索状态。离开旧模式时使其在途请求失效，避免快速切回后旧响应覆盖新页面。
        DownloadSearchViewModel.State nextState =
                new ViewModelProvider(getActivity()).get(DownloadSearchViewModel.class).getState(pageId);
        if (searchState != null && searchState != nextState) {
            searchState.requestGeneration++;
            searchState.loading = false;
            searchState.activeSearchKey = null;
            if (executor != null && !executor.isCancelled()) {
                executor.cancel();
            }
        }
        searchState = nextState;
        // 数据源
        switch (pageId) {
            case PAGE_ID_DOWNLOAD_MODPACK:
                setupRepositories(ModrinthRemoteModRepository.MODPACKS, CurseForgeRemoteModRepository.MODPACKS, RemoteModRepository.Type.MODPACK);
                break;
            case PAGE_ID_DOWNLOAD_MOD:
                setupRepositories(ModrinthRemoteModRepository.MODS, CurseForgeRemoteModRepository.MODS, RemoteModRepository.Type.MOD);
                break;
            case PAGE_ID_DOWNLOAD_RESOURCE_PACK:
                setupRepositories(ModrinthRemoteModRepository.RESOURCE_PACKS, CurseForgeRemoteModRepository.RESOURCE_PACKS, RemoteModRepository.Type.MOD);
                break;
            case PAGE_ID_DOWNLOAD_SHADER_PACK:
                setupRepositories(ModrinthRemoteModRepository.SHADER_PACKS, CurseForgeRemoteModRepository.SHADER_PACKS, RemoteModRepository.Type.MOD);
                break;
            default:
                repository = CurseForgeRemoteModRepository.WORLDS;
                aggregateCurseRepository = null;
                aggregateModrinthRepository = null;
                break;
        }
        // 下载回调（按模式决定安装目录）：触发下载时动态取当前选中的游戏目录与版本，
        // 避免页面存活期间切换目录后仍下载到旧目录
        switch (pageId) {
            case PAGE_ID_DOWNLOAD_MODPACK:
                callback = file -> Versions.downloadModpackImpl(getContext(), Profiles.getSelectedProfile(), file);
                break;
            case PAGE_ID_DOWNLOAD_MOD:
                callback = file -> download(getContext(), file, "mods");
                break;
            case PAGE_ID_DOWNLOAD_RESOURCE_PACK:
                callback = file -> download(getContext(), file, "resourcepacks");
                break;
            case PAGE_ID_DOWNLOAD_SHADER_PACK:
                callback = file -> download(getContext(), file, "shaderpacks");
                break;
            default:
                callback = null;
                break;
        }
        // 下载源（世界模式固定 CurseForge，无 Modrinth）。
        // 恢复期间临时移除监听，避免 downloadSource 变化触发 refreshCategory 的重复搜索
        downloadSource.removeListener(sourceListener);
        boolean localized = pageId != PAGE_ID_DOWNLOAD_WORLD;
        if (localized) {
            downloadSources.get().setAll(getContext().getString(R.string.mods_aggregate), getContext().getString(R.string.mods_curseforge), getContext().getString(R.string.mods_modrinth));
            downloadSource.set(getContext().getString(R.string.mods_aggregate));
        } else {
            // World results remain CurseForge-only; search routing is handled automatically in the background.
            downloadSources.get().setAll(getContext().getString(R.string.mods_curseforge));
            downloadSource.set(getContext().getString(R.string.mods_curseforge));
        }
        if (searchState.source != null) {
            downloadSource.set(searchState.source);
        }
        initSourceSpinner();
        downloadSource.addListener(sourceListener);
        // 特有控件显隐
        boolean mod = pageId == PAGE_ID_DOWNLOAD_MOD;
        binding.modloader.setVisibility(mod ? View.VISIBLE : View.GONE);
        binding.modloaderText.setVisibility(mod ? View.VISIBLE : View.GONE);
        installModpack.setVisibility(pageId == PAGE_ID_DOWNLOAD_MODPACK ? View.VISIBLE : View.GONE);
        supportChinese.set(mod || pageId == PAGE_ID_DOWNLOAD_MODPACK);
        boolean chinese = LocaleUtils.isChinese(getContext());
        translate.setVisibility((mod || pageId == PAGE_ID_DOWNLOAD_MODPACK) && chinese ? View.VISIBLE : View.GONE);
        nameEditText.setHint(supportChinese.get() ? getContext().getString(R.string.search_hint_chinese) : getContext().getString(R.string.search_hint_english));
        initHotSearches();
        if (mod) {
            binding.modloader.setSelection(searchState.modLoaderPosition);
            applyModLoader(searchState.modLoaderPosition);
        }
        // 恢复该模式的搜索条件（搜索框/游戏版本/排序；分类在分类列表就绪后恢复）
        nameEditText.setText(searchState.searchFilter);
        int versionIndex = Math.max(versionList.indexOf(searchState.userGameVersion), 0);
        gameVersionSpinner.setSelection(versionIndex);
        gameVersion.set(versionList.get(versionIndex));
        sortSpinner.setSelection(searchState.sortType.ordinal());
        sortType.set(searchState.sortType);
        // 刷新分类并恢复搜索状态（有结果直接恢复，不重新搜索）
        if (pageId == PAGE_ID_DOWNLOAD_WORLD) {
            refreshCategory(false);
        } else {
            // 本地化模式：分类走统一静态表（CurseForge/Modrinth id 成对），无需联网加载
            setupUnifiedCategories();
        }
        // 恢复搜索状态：失败恢复失败态、有结果直接恢复、在途等回调、否则重搜
        if (searchState.failed || searchState.result != null) {
            restoreResult();
        } else if (searchState.loading && executor != null && !executor.isCancelled()) {
            // 搜索仍在进行且在途回调属于本页实例（同实例切走再切回）：显示进度，回调落地后自动渲染。
            // executor 为空说明本页是销毁后重建的实例，在途回调落在旧实例上、只会写回 ViewModel 字段
            // 而不会驱动本页，等待会永久 loading（控件全禁用）——那种情况落到下面重搜
            setLoading(true);
        } else {
            search(searchState.userGameVersion, searchState.category, searchState.pageOffset, searchState.searchFilter, searchState.sortType);
        }
        typeInitialized = true;
    }
    /**
     * 本地化模式：按当前模式构建统一分类表并恢复上次选中的分类
     */
    private void setupUnifiedCategories() {
        categoryData.clear();
        categoryData.addAll(DownloadCategory.forPageId(pageId));
        ArrayList<String> labels = categoryData.stream().map(this::categoryLabel).collect(Collectors.toCollection(ArrayList::new));
        categorySpinner.setItems(labels);
        int index = 0;
        if (searchState.category instanceof DownloadCategory dc) {
            int i = categoryData.indexOf(dc);
            if (i >= 0) {
                index = i;
            }
        }
        categorySpinner.setSelection(index);
        category.set(categoryData.get(index));
    }
    /** 分类条目的显示文本 */
    private String categoryLabel(Object entry) {
        if (entry instanceof DownloadCategory dc) {
            if (dc.isAll()) {
                return getContext().getString(R.string.curse_category_0);
            }
            String localized = AndroidUtilKt.getLocalizedText(getContext(), dc.getKey());
            return localized.startsWith("curse_category_") || localized.startsWith("modrinth_category_") ? dc.getFallback() : localized;
        }
        return getLocalizedCategoryIndent((CategoryIndented) entry);
    }
    /**
     * 下载源 spinner 初始化/刷新（数据与显隐随模式变化）
     */
    private void initSourceSpinner() {
        sourceText.setVisibility(downloadSources.getSize() > 1 ? View.VISIBLE : View.GONE);
        sourceSpinner.setVisibility(downloadSources.getSize() > 1 ? View.VISIBLE : View.GONE);
        if (downloadSources.getSize() > 1) {
            sourceSpinner.setItems(new ArrayList<>(downloadSources));
            sourceSpinner.setWarningItem(getContext().getString(R.string.mods_curseforge), "⚠", Color.RED);
            sourceSpinner.setSelection(sourceIndexOf(downloadSource.get()));
            sourceSpinner.setOnItemSelectedListener((index, item) -> downloadSource.set(item));
        }
    }
    /** 下载源在下拉项中的下标（聚合/CurseForge/Modrinth），未知值按聚合处理 */
    private int sourceIndexOf(String source) {
        if (getContext().getString(R.string.mods_curseforge).equals(source)) return 1;
        if (getContext().getString(R.string.mods_modrinth).equals(source)) return 2;
        return 0;
    }
    /**
     * 按模式构建仓库：跟随下载源的动态仓库 + 聚合搜索的两个固定源仓库
     */
    private void setupRepositories(RemoteModRepository modrinth, RemoteModRepository curse, RemoteModRepository.Type type) {
        repository = new LocalizedRepository(modrinth, curse, type, null);
        aggregateCurseRepository = new LocalizedRepository(modrinth, curse, type, getContext().getString(R.string.mods_curseforge));
        aggregateModrinthRepository = new LocalizedRepository(modrinth, curse, type, getContext().getString(R.string.mods_modrinth));
    }
    /**
     * 本地化仓库（Modrinth/CurseForge 双源，按模式指定仓库与类型）；
     * pinnedSource 非空时固定为该源（聚合搜索的两个分支各持有一个固定实例），为空时跟随页面选中的下载源
     */
    private class LocalizedRepository extends LocalizedRemoteModRepository {
        private final RemoteModRepository modrinthRepository;
        private final RemoteModRepository curseRepository;
        private final Type type;
        private final String pinnedSource;
        LocalizedRepository(RemoteModRepository modrinthRepository, RemoteModRepository curseRepository, Type type, String pinnedSource) {
            this.modrinthRepository = modrinthRepository;
            this.curseRepository = curseRepository;
            this.type = type;
            this.pinnedSource = pinnedSource;
        }
        private boolean useModrinth() {
            String modrinth = getContext().getString(R.string.mods_modrinth);
            return modrinth.equals(pinnedSource != null ? pinnedSource : downloadSource.get());
        }
        @Override
        protected RemoteModRepository getBackedRemoteModRepository() {
            if (useModrinth()) {
                return modrinthRepository;
            } else {
                return curseRepository;
            }
        }
        @Override
        protected SortType getBackedRemoteModRepositorySortOrder() {
            if (useModrinth()) {
                return SortType.NAME;
            } else {
                return SortType.POPULARITY;
            }
        }
        @Override
        public Type getType() {
            return type;
        }
        @Override
        public Optional<RemoteMod.Version> getRemoteVersionByLocalFile(LocalModFile localModFile, Path file) throws IOException {
            RemoteModRepository backed = getBackedRemoteModRepository();
            if (backed instanceof CurseForgeRemoteModRepository curseForge) {
                return curseForge.getRemoteVersionByLocalFile(localModFile, file, downloadProvider);
            }
            return backed.getRemoteVersionByLocalFile(localModFile, file);
        }
        @Override
        public Stream<RemoteMod.Version> getRemoteVersionsById(String id) throws IOException {
            RemoteModRepository backed = getBackedRemoteModRepository();
            if (backed instanceof CurseForgeRemoteModRepository curseForge) {
                return curseForge.getRemoteVersionsById(id, downloadProvider);
            }
            return backed.getRemoteVersionsById(id);
        }
    }
    /** 当前是否为聚合搜索（下载源选中聚合，仅本地化模式可选） */
    private boolean isAggregate() {
        return pageId != PAGE_ID_DOWNLOAD_WORLD && getContext().getString(R.string.mods_aggregate).equals(downloadSource.get());
    }
    /**
     * 条目对应的仓库：始终按条目自身来源路由。单源模式下搜索条目来源与所选下载源一致，
     * 返回当前仓库（行为不变）；收藏页跳转等外部入口传入的条目来源可能与当前下载源不同，
     * 此时路由到条目自身来源的仓库才正确
     */
    RemoteModRepository repositoryFor(RemoteMod mod) {
        // 保持 FCL 的来源路由规则，但未知类型不能默认为 Modrinth，回退到当前动态仓库。
        if (mod == null || mod.getData() == null) {
            return repository;
        }
        Object data = mod.getData();
        boolean curse = data instanceof CurseAddon;
        boolean modrinth = isModrinthSearchResultClass(data.getClass());
        if (!curse && !modrinth) {
            return repository;
        }
        return repositoryForSource(
                curse, isAggregate(), isModrinthSourceSelected(),
                aggregateCurseRepository, aggregateModrinthRepository, repository);
    }
    /**
     * 聚合搜索中的 CurseForge 项目在其 API 不可用时，允许详情页回退到 Modrinth。
     * 仅对聚合模式启用，单源模式仍严格遵循用户选择的数据源。
     */
    RemoteModRepository fallbackRepositoryFor(RemoteMod mod) {
        if (!isAggregate() || mod == null || !(mod.getData() instanceof CurseAddon)) {
            return null;
        }
        return aggregateModrinthRepository;
    }
    /** 识别完整 Modrinth 项目与轻量搜索结果，避免详情页把后者误路由到 CurseForge。 */
    static boolean isModrinthSearchResultClass(Class<?> type) {
        return type != null && (ModrinthRemoteModRepository.Project.class.isAssignableFrom(type)
                || ModrinthRemoteModRepository.ProjectSearchResult.class.isAssignableFrom(type));
    }
    /**
     * 与 FCL 原版保持一致：聚合搜索按结果来源路由；单源搜索优先使用当前仓库，
     * 对缓存中来自另一平台的条目才切换到对应固定仓库。
     */
    static <T> T repositoryForSource(boolean curseForge, boolean aggregate, boolean modrinthSourceSelected,
                                     T curseRepository, T modrinthRepository, T fallback) {
        if (!aggregate && curseForge == modrinthSourceSelected) {
            return fallback;
        }
        T sourceRepository = curseForge ? curseRepository : modrinthRepository;
        return sourceRepository != null ? sourceRepository : fallback;
    }
    /** 聚合模式下条目的来源标注（CurseForge/Modrinth 平台名），单源模式返回空串 */
    String getSourceLabel(RemoteMod mod) {
        if (!isAggregate() || mod == null || mod.getData() == null) return "";
        if (mod.getData() instanceof CurseAddon) {
            return getContext().getString(R.string.mods_curseforge);
        }
        if (isModrinthSearchResultClass(mod.getData().getClass())) {
            return getContext().getString(R.string.mods_modrinth);
        }
        if (mod.getData() instanceof McModSearchClient.Result) return "MC百科";
        return "";
    }
    /**
     * 本地文件反查远程版本：聚合模式同时反查 Modrinth 与 CurseForge 源并合并全部命中，
     * 同一 mod 双平台都有收录时两个平台的项目 id 都能命中列表"已安装"标记，
     * 不会因 Modrinth 命中短路而漏标 CurseForge 条目。
     * 单源失败只记日志不丢另一源结果；两源均无命中且存在异常时抛出首个异常。
     * 其余模式使用当前仓库（至多一个结果）
     */
    List<RemoteMod.Version> getRemoteVersionsByLocalFile(LocalModFile localModFile, Path file) throws IOException {
        if (isAggregate()) {
            List<RemoteMod.Version> result = new ArrayList<>(2);
            IOException firstFailure = null;
            try {
                aggregateModrinthRepository.getRemoteVersionByLocalFile(localModFile, file).ifPresent(result::add);
            } catch (IOException e) {
                firstFailure = e;
                Logging.LOG.log(Level.WARNING, "Failed to lookup local file on Modrinth " + file, e);
            }
            try {
                aggregateCurseRepository.getRemoteVersionByLocalFile(localModFile, file).ifPresent(result::add);
            } catch (IOException e) {
                if (firstFailure == null) firstFailure = e;
                Logging.LOG.log(Level.WARNING, "Failed to lookup local file on CurseForge " + file, e);
            }
            if (result.isEmpty() && firstFailure != null) {
                throw firstFailure;
            }
            return result;
        }
        return repository.getRemoteVersionByLocalFile(localModFile, file)
                .map(Collections::singletonList)
                .orElseGet(Collections::emptyList);
    }
    public void setLoading(boolean loading) {
        Schedulers.androidUIThread().execute(() -> {
            search.setEnabled(!loading);
            nameEditText.setEnabled(!loading);
            sourceSpinner.setEnabled(!loading);
            gameVersionSpinner.setEnabled(!loading);
            categorySpinner.setEnabled(!loading);
            sortSpinner.setEnabled(!loading);
            progressBar.setVisibility(loading ? View.VISIBLE : View.GONE);
            listLayout.setVisibility(loading ? View.GONE : View.VISIBLE);
            recyclerView.setVisibility(loading ? View.GONE : View.VISIBLE);
            if (loading) {
                retry.setVisibility(View.GONE);
            }
        });
    }
    public void setFailed() {
        Schedulers.androidUIThread().execute(() -> {
            retry.setVisibility(View.VISIBLE);
            progressBar.setVisibility(View.GONE);
            listLayout.setVisibility(View.GONE);
            recyclerView.setVisibility(View.GONE);
        });
    }
    public void search() {
        search(gameVersion.get(),
                category.get(),
                pageOffset.get(),
                Objects.requireNonNull(nameEditText.getText()).toString(),
                sortType.get());
    }
    public void search(String userGameVersion, Object category, int pageOffset, String searchFilter, RemoteModRepository.SortType sort) {
        String requestKey = buildSearchRequestKey(userGameVersion, category, pageOffset, searchFilter, sort);
        if (shouldSuppressDuplicateSearch(searchState.loading, searchState.activeSearchKey, requestKey)) {
            LOG.info("[MOD_DIAG] duplicate_search_suppressed mode=" + pageId
                    + " source=" + downloadSource.get() + " pageOffset=" + pageOffset);
            return;
        }
        retrySearch = null;
        setLoading(true);
        if (executor != null && !executor.isCancelled()) {
            executor.cancel();
        }
        // 保存搜索条件与状态机相位，模式切换后据此恢复
        searchState.userGameVersion = userGameVersion;
        searchState.category = category;
        searchState.pageOffset = pageOffset;
        searchState.searchFilter = searchFilter;
        searchState.sortType = sort;
        searchState.source = downloadSource.get();
        searchState.loading = true;
        searchState.activeSearchKey = requestKey;
        searchState.failed = false;
        int searchPageId = pageId;
        DownloadSearchViewModel.State startState = searchState;
        long requestGeneration = ++startState.requestGeneration;
        // 在后台线程启动前固定本次请求的来源与仓库。切换来源/模式时，旧请求不能偷读新页面的可变字段。
        String selectedSource = downloadSource.get();
        boolean aggregateSearch = searchPageId != PAGE_ID_DOWNLOAD_WORLD
                && getContext().getString(R.string.mods_aggregate).equals(selectedSource);
        DownloadProvider searchDownloadProvider = automaticSearchDownloadProvider;
        boolean modrinthSourceSelected = searchPageId != PAGE_ID_DOWNLOAD_WORLD
                && getContext().getString(R.string.mods_modrinth).equals(selectedSource);
        RemoteModRepository selectedRepository = searchPageId == PAGE_ID_DOWNLOAD_WORLD
                ? repository
                : modrinthSourceSelected ? aggregateModrinthRepository : aggregateCurseRepository;
        RemoteModRepository curseSearchRepository = aggregateCurseRepository;
        RemoteModRepository modrinthSearchRepository = aggregateModrinthRepository;
        RemoteModRepository.Category selectedCategory = toSingleSourceCategory(category, modrinthSourceSelected);
        final boolean worldSearch = searchPageId == PAGE_ID_DOWNLOAD_WORLD;
        final long worldDiagnosticId = worldSearch ? WorldSearchDiagnostics.nextRequestId() : -1L;
        final long resourceFlowId = ResourceFlowDiagnostics.nextFlowId();
        final long resourceFlowStartedNanos = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] search_begin flowId=" + resourceFlowId + " mode=" + searchPageId + " source=" + selectedSource + " aggregate=" + aggregateSearch + " provider=" + WorldSearchDiagnostics.providerName(searchDownloadProvider));
        LOG.info("[MOD_DIAG] search_start mode=" + searchPageId
                + " source=" + selectedSource
                + " automaticMirrorFallback=true"
                + " aggregate=" + aggregateSearch
                + " selectedRepository=" + (selectedRepository == null ? "<null>" : selectedRepository.getClass().getName())
                + " gameVersion=" + userGameVersion
                + " pageOffset=" + pageOffset
                + " searchFilterLength=" + (searchFilter == null ? 0 : searchFilter.length()));
        // 与 FCL 原版保持一致：模组页按当前所选加载器排除确定不兼容的项目。
        // 在发起请求时快照加载器，避免页面切换后旧任务读取到新选择。
        ModLoaderType loaderForSearch = searchPageId == PAGE_ID_DOWNLOAD_MOD ? selectedModLoader : null;
        executor = Task.supplyAsync(() -> {
                    ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
                    if (worldSearch) WorldSearchDiagnostics.bindRequestId(worldDiagnosticId);
                    try {
                    SearchOutcome outcome;
                    if (aggregateSearch) {
                        outcome = searchAggregated(curseSearchRepository, modrinthSearchRepository,
                                searchDownloadProvider, userGameVersion, category instanceof DownloadCategory dc ? dc : null,
                                pageOffset, searchFilter, sort, loaderForSearch,
                                searchPageId == PAGE_ID_DOWNLOAD_MOD);
                    } else {
                        long sourceStartedNanos = System.nanoTime();
                        LOG.info("[RESOURCE_FLOW_DIAG] source_begin flowId=" + resourceFlowId + " source=" + (selectedRepository == null ? "none" : selectedRepository.getClass().getSimpleName()));
                        RemoteModRepository.SearchResult result = selectedRepository.search(
                                searchDownloadProvider, userGameVersion, selectedCategory, pageOffset,
                                SEARCH_PAGE_SIZE, searchFilter, sort, RemoteModRepository.SortOrder.DESC);
                        ArrayList<RemoteMod> items = (ArrayList<RemoteMod>) result.getResults().collect(Collectors.toList());
                        LOG.info("[RESOURCE_FLOW_DIAG] source_success flowId=" + resourceFlowId + " source=" + selectedRepository.getClass().getSimpleName() + " count=" + items.size() + " pages=" + result.getTotalPages() + " elapsed=" + ResourceFlowDiagnostics.elapsed(sourceStartedNanos));
                        outcome = new SearchOutcome(items, result.getTotalPages(), null);
                    }
                    int rawResultCount = outcome.mods().size();
                    ArrayList<RemoteMod> displayable = filterRenderableSearchResults(outcome.mods());
                    int renderableCount = displayable.size();
                    // 恢复 FCL 原版加载器兼容性筛选。若某源版本接口暂时异常，沿用 FCL 行为保留条目，
                    // 避免单个平台瞬时故障把整页搜索结果清空。
                    if (loaderForSearch != null && !aggregateSearch) {
                        displayable = (ArrayList<RemoteMod>) displayable.parallelStream().filter(mod -> {
                            try {
                                RemoteModRepository itemRepository = repositoryForSource(
                                        mod.getData() instanceof CurseAddon,
                                        aggregateSearch,
                                        modrinthSourceSelected,
                                        curseSearchRepository,
                                        modrinthSearchRepository,
                                        selectedRepository);
                                ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
                                try {
                                    return mod.getData().loadVersions(itemRepository)
                                            .flatMap(version -> version.loaders().stream())
                                            .collect(Collectors.toCollection(ArrayList::new))
                                            .contains(loaderForSearch);
                                } finally {
                                    ResourceFlowDiagnostics.clearFlowId();
                                }
                            } catch (Throwable ignore) {
                                LOG.log(Level.WARNING, "[RESOURCE_FILTER_DIAG] compatibility_check_failed flowId=" + resourceFlowId + " project=" + mod.getSlug(), ignore);
                                return true;
                            }
                        }).collect(Collectors.toCollection(ArrayList::new));
                    }
                    ResourceFlowDiagnostics.associateAll(displayable, resourceFlowId);
                    LOG.info("[RESOURCE_FLOW_DIAG] search_pipeline_complete flowId=" + resourceFlowId + " raw=" + rawResultCount + " renderable=" + renderableCount + " final=" + displayable.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
                    return outcome.withMods(displayable);
                    } finally {
                        if (worldSearch) WorldSearchDiagnostics.clearRequestId();
                        ResourceFlowDiagnostics.clearFlowId();
                    }
                })
                .whenComplete(Schedulers.androidUIThread(), (outcome, exception) -> {
                    if (exception != null) {
                        LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] search_failed flowId=" + resourceFlowId + " error=" + ResourceFlowDiagnostics.errorType(exception) + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos), exception);
                        LOG.log(Level.WARNING, "[MOD_DIAG] search_failed mode=" + searchPageId
                                + " source=" + selectedSource
                                + " automaticMirrorFallback=true", exception);
                    } else {
                        LOG.info("[RESOURCE_FLOW_DIAG] search_complete flowId=" + resourceFlowId + " resultCount=" + (outcome == null ? -1 : outcome.mods().size()) + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
                        LOG.info("[MOD_DIAG] search_success mode=" + searchPageId
                                + " source=" + selectedSource
                                + " automaticMirrorFallback=true"
                                + " resultCount=" + (outcome == null ? -1 : outcome.mods().size())
                                + " totalPages=" + (outcome == null ? -1 : outcome.totalPages()));
                    }
                    // 同一模式内的新请求拥有更高序号；旧网络响应即使无法及时取消，也不得回写列表或 loading。
                    if (startState.requestGeneration != requestGeneration) {
                        LOG.warning("[RESOURCE_FLOW_DIAG] stale_search_response_dropped flowId=" + resourceFlowId + " generation=" + requestGeneration + " current=" + startState.requestGeneration);
                        return;
                    }
                    // 模式已切换时跳过过期回调。模式切换时已复位该状态的 loading。
                    if (searchPageId != pageId) {
                        LOG.warning("[RESOURCE_FLOW_DIAG] mode_changed_response_dropped flowId=" + resourceFlowId + " requestMode=" + searchPageId + " currentMode=" + pageId);
                        startState.loading = false;
                        startState.activeSearchKey = null;
                        return;
                    }
                    if (exception instanceof CancellationException) {
                        // No newer request owns this generation. Clear the in-flight marker so
                        // a cancelled request cannot leave the page permanently stuck in loading.
                        startState.loading = false;
                        startState.activeSearchKey = null;
                        if (searchPageId == pageId && !getActivity().isDestroyed() && !getActivity().isFinishing()) {
                            setLoading(false);
                            if (startState.result == null) {
                                setFailed();
                                startState.failed = true;
                                retrySearch = () -> search(userGameVersion, category, pageOffset, searchFilter, sort);
                            }
                        }
                        return;
                    }
                    startState.loading = false;
                    startState.activeSearchKey = null;
                    // 宿主 Activity 已销毁（切换缩放/语言重建后在途回调落地）：只保存纯数据，不再访问旧视图。
                    if (getActivity().isDestroyed() || getActivity().isFinishing()) {
                        LOG.warning("[RESOURCE_FLOW_DIAG] response_after_activity_destroyed flowId=" + resourceFlowId + " success=" + (exception == null));
                        if (exception == null) {
                            startState.result = outcome.mods();
                            startState.pageCount = outcome.totalPages();
                        } else {
                            startState.failed = true;
                            startState.result = null;
                            startState.pageCount = -1;
                        }
                        return;
                    }
                    setLoading(false);
                    if (exception == null) {
                        pageCount.set(outcome.totalPages());
                        // 保存搜索结果与 adapter，切回该模式时直接恢复显示
                        startState.failed = false;
                        startState.result = outcome.mods();
                        startState.pageCount = outcome.totalPages();
                        adapter = createAdapter(outcome.mods());
                        startState.adapter = adapter;
                        recyclerView.setLayoutManager(new LinearLayoutManager(getContext()));
                        recyclerView.setAdapter(adapter);
                        LOG.info("[RESOURCE_FLOW_DIAG] search_rendered flowId=" + resourceFlowId + " adapterCount=" + adapter.getItemCount() + " recyclerVisibility=" + recyclerView.getVisibility() + " elapsed=" + ResourceFlowDiagnostics.elapsed(resourceFlowStartedNanos));
                        if (outcome.partialWarning() != null) {
                            Toast.makeText(getContext(), outcome.partialWarning(), Toast.LENGTH_LONG).show();
                        }
                    } else {
                        setFailed();
                        startState.failed = true;
                        pageCount.set(-1);
                        startState.result = null;
                        startState.pageCount = -1;
                        startState.adapter = null;
                        retrySearch = () -> search(userGameVersion, category, pageOffset, searchFilter, sort);
                    }
                }).executor(true);
    }
    /** Stable key for every input that can change the result set. */
    String buildSearchRequestKey(String userGameVersion, Object category, int pageOffset,
                                 String searchFilter, RemoteModRepository.SortType sort) {
        return buildSearchRequestKey(pageId, downloadSource.get(), userGameVersion, category,
                pageOffset, searchFilter, sort,
                pageId == PAGE_ID_DOWNLOAD_MOD ? searchState.modLoaderPosition : -1);
    }
    static String buildSearchRequestKey(int pageId, String source, String userGameVersion,
                                        Object category, int pageOffset, String searchFilter,
                                        RemoteModRepository.SortType sort, int modLoaderPosition) {
        return pageId + "|" + Objects.toString(source, "")
                + "|" + Objects.toString(userGameVersion, "")
                + "|" + Objects.toString(category, "")
                + "|" + pageOffset
                + "|" + Objects.toString(searchFilter, "")
                + "|" + Objects.toString(sort, "")
                + "|" + (pageId == PAGE_ID_DOWNLOAD_MOD ? modLoaderPosition : -1);
    }
    static boolean shouldSuppressDuplicateSearch(boolean loading, String activeKey, String requestKey) {
        return loading && requestKey != null && requestKey.equals(activeKey);
    }
    /**
     * 聚合搜索严格按优先级顺序执行：先查 Modrinth；只有没有当前加载器可用的结果时才查询 CurseForge。
     * 分类筛选按各源自身的 id 过滤；Modrinth 请求失败也会进入 CurseForge 兜底。
     * 版本兼容性接口临时失败时保留条目，避免误删；两个来源均不可用时才报告搜索失败。
     * 参考 ResourceSearcher（https://github.com/Meloong-Git/PCL/blob/main/Plain%20Craft%20Launcher%202/Modules/Resource/ResourceSearcher.vb）
     */
    private SearchOutcome searchAggregated(RemoteModRepository curseSearchRepository,
                                           RemoteModRepository modrinthSearchRepository,
                                           DownloadProvider searchDownloadProvider,
                                           String userGameVersion, @Nullable DownloadCategory category,
                                           int pageOffset, String searchFilter,
                                           RemoteModRepository.SortType sort,
                                           @Nullable ModLoaderType loaderForSearch,
                                           boolean allowMcModFallback) throws IOException {
        boolean canSearchModrinth = category == null || category.isAll() || category.getMrId() != null;
        boolean canSearchCurseForge = category == null || category.isAll() || category.getCfId() != null;
        RemoteModRepository.SearchResult modrinthResult = null;
        IOException modrinthError = null;
        long flowId = ResourceFlowDiagnostics.currentOrNewFlowId();
        if (canSearchModrinth) {
            long started = System.nanoTime();
            LOG.info("[RESOURCE_FLOW_DIAG] source_begin flowId=" + flowId + " source=Modrinth");
            try {
                CompletableFuture<RemoteModRepository.SearchResult> future = CompletableFuture.supplyAsync(() -> {
                    ResourceFlowDiagnostics.bindFlowId(flowId);
                    try {
                        return searchUnchecked(modrinthSearchRepository, searchDownloadProvider, userGameVersion, toModrinthCategory(category), pageOffset, searchFilter, sort);
                    } finally {
                        ResourceFlowDiagnostics.clearFlowId();
                    }
                }, Schedulers.io());
                modrinthResult = joinSearch(future);
                LOG.info("[RESOURCE_FLOW_DIAG] source_request_success flowId=" + flowId + " source=Modrinth elapsed=" + ResourceFlowDiagnostics.elapsed(started));
            } catch (IOException e) {
                modrinthError = e;
                LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] source_failed flowId=" + flowId + " source=Modrinth elapsed=" + ResourceFlowDiagnostics.elapsed(started), e);
                Logging.LOG.log(Level.WARNING, "聚合搜索 Modrinth 主源失败，准备尝试 CurseForge 兜底", e);
            }
        }
        ArrayList<RemoteMod> modrinthMods = modrinthResult == null
                ? new ArrayList<>()
                : modrinthResult.getResults().collect(Collectors.toCollection(ArrayList::new));
        int modrinthRawCount = modrinthMods.size();
        modrinthMods = filterLoaderCompatibleResults(modrinthMods, loaderForSearch,
                curseSearchRepository, modrinthSearchRepository);
        int modrinthCompatibleCount = modrinthMods.size();
        // Apply the same renderability checks before deciding whether to skip fallback sources.
        modrinthMods = filterRenderableSearchResults(modrinthMods);
        LOG.info("[RESOURCE_FLOW_DIAG] source_filtered flowId=" + flowId + " source=Modrinth raw=" + modrinthRawCount
                + " compatible=" + modrinthCompatibleCount + " renderable=" + modrinthMods.size());
        if (!modrinthMods.isEmpty()) {
            Logging.LOG.info("[MOD_SEARCH_ROUTE] source=Modrinth resultCount=" + modrinthMods.size()
                    + " curseForgeFallback=skipped");
            return new SearchOutcome(modrinthMods, modrinthResult.getTotalPages(), null);
        }
        // MC百科 remains a narrow second-priority source: only author-linked projects
        // with a real, compatible file URL are returned. Empty results continue to CurseForge.
        long mcModStarted = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] source_begin flowId=" + flowId + " source=MC百科");
        try {
            McModSearchClient.Page page = McModSearchClient.searchInstallableFallback(searchFilter,
                    pageOffset, SEARCH_PAGE_SIZE, allowMcModFallback, category == null || category.isAll(),
                    searchDownloadProvider, userGameVersion, loaderForSearch);
            ArrayList<RemoteMod> mcModResults = page == null
                    ? new ArrayList<>()
                    : filterRenderableSearchResults(page.results());
            LOG.info("[RESOURCE_FLOW_DIAG] source_complete flowId=" + flowId + " source=MC百科 raw="
                    + (page == null ? -1 : page.results().size()) + " renderable=" + mcModResults.size()
                    + " elapsed=" + ResourceFlowDiagnostics.elapsed(mcModStarted));
            if (!mcModResults.isEmpty()) {
                ResourceFlowDiagnostics.associateAll(mcModResults, flowId);
                Logging.LOG.info("[MOD_SEARCH_ROUTE] source=MC百科_INSTALLABLE resultCount="
                        + mcModResults.size());
                return new SearchOutcome(mcModResults, page.totalPages(),
                        "MC百科备用：仅显示已核实存在可安装文件的作者关联项目。");
            }
        } catch (IOException mcModError) {
            Logging.LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] source_failed flowId=" + flowId + " source=MC百科 elapsed=" + ResourceFlowDiagnostics.elapsed(mcModStarted), mcModError);
            Logging.LOG.log(Level.WARNING, "MC百科 installable fallback failed", mcModError);
        }
        if (!canSearchCurseForge) {
            if (modrinthError != null) {
                throw modrinthError;
            }
            return new SearchOutcome(new ArrayList<>(),
                    modrinthResult == null ? 0 : modrinthResult.getTotalPages(), null);
        }
        // CurseForge is a last-resort source: query it only after Modrinth has failed
        // or returned no installable projects for the same search/filter.
        RemoteModRepository.SearchResult curseResult = null;
        IOException curseError = null;
        long curseStarted = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] source_begin flowId=" + flowId + " source=CurseForge timeoutMs=8000");
        try {
            CompletableFuture<RemoteModRepository.SearchResult> future = CompletableFuture.supplyAsync(() -> {
                ResourceFlowDiagnostics.bindFlowId(flowId);
                try {
                    return searchUnchecked(curseSearchRepository, searchDownloadProvider, userGameVersion, toCurseCategory(category), pageOffset, searchFilter, sort);
                } finally {
                    ResourceFlowDiagnostics.clearFlowId();
                }
            }, Schedulers.io());
            curseResult = joinSearch(future, 8_000L);
            LOG.info("[RESOURCE_FLOW_DIAG] source_request_success flowId=" + flowId + " source=CurseForge elapsed=" + ResourceFlowDiagnostics.elapsed(curseStarted));
        } catch (IOException e) {
            curseError = e;
            LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] source_failed flowId=" + flowId + " source=CurseForge elapsed=" + ResourceFlowDiagnostics.elapsed(curseStarted), e);
            Logging.LOG.log(Level.WARNING, "聚合搜索 CurseForge 兜底源失败", e);
        }
        ArrayList<RemoteMod> curseMods = curseResult == null
                ? new ArrayList<>()
                : curseResult.getResults().collect(Collectors.toCollection(ArrayList::new));
        int curseRawCount = curseMods.size();
        curseMods = filterLoaderCompatibleResults(curseMods, loaderForSearch,
                curseSearchRepository, modrinthSearchRepository);
        int curseCompatibleCount = curseMods.size();
        curseMods = filterRenderableSearchResults(curseMods);
        LOG.info("[RESOURCE_FLOW_DIAG] source_filtered flowId=" + flowId + " source=CurseForge raw=" + curseRawCount
                + " compatible=" + curseCompatibleCount + " renderable=" + curseMods.size());
        if (curseResult == null && modrinthError != null) {
            throw modrinthError;
        }
        if (curseResult == null && curseError != null && modrinthResult == null) {
            throw curseError;
        }
        String warning = modrinthError != null
                ? getContext().getString(R.string.search_aggregate_partial,
                        getContext().getString(R.string.mods_modrinth),
                        getContext().getString(R.string.mods_curseforge))
                : null;
        Logging.LOG.info("[MOD_SEARCH_ROUTE] source=CurseForge fallbackReason="
                + (modrinthError == null ? "modrinth_empty" : "modrinth_failed")
                + " resultCount=" + curseMods.size());
        return new SearchOutcome(curseMods,
                curseResult == null ? 0 : curseResult.getTotalPages(), warning);
    }
    /**
     * 在决定是否启动 CurseForge 兜底前，先应用当前加载器兼容性筛选。
     * 如果 Modrinth 只返回了其他加载器的项目，这些项目不应阻止 CurseForge 兜底。
     * 版本接口临时失败时沿用原版行为保留条目，避免网络抖动误删结果。
     */
    private ArrayList<RemoteMod> filterLoaderCompatibleResults(
            List<RemoteMod> mods, @Nullable ModLoaderType loader,
            RemoteModRepository curseSearchRepository,
            RemoteModRepository modrinthSearchRepository) {
        if (loader == null || mods.isEmpty()) {
            return new ArrayList<>(mods);
        }
        return mods.parallelStream().filter(mod -> {
            try {
                RemoteModRepository itemRepository = repositoryForSource(
                        mod.getData() instanceof CurseAddon, true, false,
                        curseSearchRepository, modrinthSearchRepository, null);
                return mod.getData().loadVersions(itemRepository)
                        .flatMap(version -> version.loaders().stream())
                        .anyMatch(loader::equals);
            } catch (Throwable ignore) {
                return true;
            }
        }).collect(Collectors.toCollection(ArrayList::new));
    }
    /** 单源检索的分类参数：世界模式为原生分类直传，本地化模式按当前下载源取统一条目的对应平台 id */
    private RemoteModRepository.Category toSingleSourceCategory(Object entry, boolean modrinthSourceSelected) {
        if (entry instanceof RemoteModRepository.Category nativeCategory) {
            return nativeCategory;
        }
        if (entry instanceof CategoryIndented indented) {
            return indented.category();
        }
        return modrinthSourceSelected ? toModrinthCategory(entry) : toCurseCategory(entry);
    }
    /** 统一分类条目转 CurseForge 检索分类（无对应分类返回 null；检索时读取 self 的 id） */
    private static RemoteModRepository.Category toCurseCategory(Object entry) {
        if (!(entry instanceof DownloadCategory dc) || dc.getCfId() == null) {
            return null;
        }
        CurseAddon.Category self = new CurseAddon.Category(dc.getCfId(), 432, dc.getFallback(), "", "", "", Instant.EPOCH, false, 0, 0);
        return new RemoteModRepository.Category(self, String.valueOf(dc.getCfId()), List.of());
    }
    /** 统一分类条目转 Modrinth 检索分类（无对应分类返回 null；检索时仅读取 id） */
    private static RemoteModRepository.Category toModrinthCategory(Object entry) {
        if (!(entry instanceof DownloadCategory dc) || dc.getMrId() == null) {
            return null;
        }
        return new RemoteModRepository.Category(null, dc.getMrId(), List.of());
    }
    private boolean isModrinthSourceSelected() {
        return pageId != PAGE_ID_DOWNLOAD_WORLD && getContext().getString(R.string.mods_modrinth).equals(downloadSource.get());
    }
    /** 在异步线程执行单源搜索：Supplier 不允许受检异常，IOException 包装为 UncheckedIOException 传递 */
    private static RemoteModRepository.SearchResult searchUnchecked(RemoteModRepository repository, DownloadProvider downloadProvider, String gameVersion, RemoteModRepository.Category category, int pageOffset, String searchFilter, RemoteModRepository.SortType sort) {
        try {
            return repository.search(downloadProvider, gameVersion, category, pageOffset, SEARCH_PAGE_SIZE, searchFilter, sort, RemoteModRepository.SortOrder.DESC);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
    /** 取异步搜索结果，统一包装为 IOException */
    private static RemoteModRepository.SearchResult joinSearch(CompletableFuture<RemoteModRepository.SearchResult> future) throws IOException {
        return joinSearch(future, 0L);
    }
    /** 可选硬等待上限；超时后取消 future，避免迟到结果进入页面。 */
    private static RemoteModRepository.SearchResult joinSearch(
            CompletableFuture<RemoteModRepository.SearchResult> future, long timeoutMillis) throws IOException {
        try {
            return timeoutMillis > 0L
                    ? future.get(timeoutMillis, TimeUnit.MILLISECONDS)
                    : future.get();
        } catch (TimeoutException e) {
            future.cancel(true);
            throw new IOException("CurseForge search timed out after " + timeoutMillis + " ms", e);
        } catch (InterruptedException e) {
            future.cancel(true);
            Thread.currentThread().interrupt();
            throw new IOException(e);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            if (cause instanceof UncheckedIOException unchecked && unchecked.getCause() != null) {
                cause = unchecked.getCause();
            }
            if (cause instanceof IOException io) {
                throw io;
            }
            throw new IOException(cause);
        }
    }
    /** 条目唯一键：仅保留字母数字并转小写（空串返回 null，表示不参与去重） */
    private static String normalizeKey(String value) {
        if (value == null) return null;
        StringBuilder result = new StringBuilder(value.length());
        for (char c : value.toCharArray()) {
            if (Character.isLetterOrDigit(c)) result.append(Character.toLowerCase(c));
        }
        String normalized = result.toString();
        return normalized.isEmpty() ? null : normalized;
    }
    /** 从本地维护的项目映射表读取 CurseForge 项目对应的 Modrinth slug；不猜测跨平台 ID。 */
    private static String curatedModrinthSlug(RemoteMod curseForgeMod) {
        ModProjectInfo info = AddonProjectInfoRegistry.MOD.getInfoByCurseForgeId(curseForgeMod.getSlug());
        return info == null ? null : info.modrinthId();
    }
    /**
     * Extract the provider's project update timestamp from its actual API model.
     * RemoteMod is only the shared display wrapper and intentionally has no timestamp.
     */
    private static Instant lastModified(RemoteMod mod) {
        if (mod == null || mod.getData() == null) {
            return null;
        }
        Object data = mod.getData();
        if (data instanceof CurseAddon curseAddon) {
            return curseAddon.dateModified();
        }
        if (data instanceof ModrinthRemoteModRepository.ProjectSearchResult searchResult) {
            return searchResult.dateModified();
        }
        if (data instanceof ModrinthRemoteModRepository.Project project) {
            return project.updated();
        }
        return null;
    }
    private static boolean isCrossSourceDuplicate(RemoteMod first, RemoteMod second) {
        if (first == null || second == null || first.getData() == null || second.getData() == null) {
            return false;
        }
        boolean firstCurse = first.getData() instanceof CurseAddon;
        boolean secondCurse = second.getData() instanceof CurseAddon;
        boolean firstModrinth = isModrinthSearchResultClass(first.getData().getClass());
        boolean secondModrinth = isModrinthSearchResultClass(second.getData().getClass());
        if (!(firstCurse && secondModrinth) && !(secondCurse && firstModrinth)) {
            return false;
        }
        RemoteMod curseMod = firstCurse ? first : second;
        String mappedModrinthSlug = curatedModrinthSlug(curseMod);
        return CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                first.getSlug(), lastModified(first), firstCurse,
                second.getSlug(), lastModified(second), secondCurse,
                mappedModrinthSlug);
    }
    private static void addIfDistinct(ArrayList<RemoteMod> merged, RemoteMod mod) {
        for (RemoteMod existing : merged) {
            if (isCrossSourceDuplicate(existing, mod)) {
                Logging.LOG.info("[MOD_DIAG] aggregate_duplicate_suppressed"
                        + " title=" + mod.getTitle()
                        + " slug=" + mod.getSlug()
                        + " keptSource=" + existing.getData().getClass().getSimpleName()
                        + " skippedSource=" + mod.getData().getClass().getSimpleName());
                return;
            }
        }
        merged.add(mod);
    }
    /**
     * Search APIs occasionally return incomplete project records. They cannot be opened safely
     * by the FCL detail page, so discard only malformed entries instead of rendering blank rows.
     */
    static ArrayList<RemoteMod> filterRenderableSearchResults(List<RemoteMod> results) {
        ArrayList<RemoteMod> valid = new ArrayList<>(results.size());
        int nullRecords = 0;
        int missingSource = 0;
        int missingTitle = 0;
        int missingSlug = 0;
        int missingProjectIdentity = 0;
        int missingVersionMetadata = 0;
        int curseForgeRecords = 0;
        int modrinthRecords = 0;
        for (RemoteMod mod : results) {
            if (mod == null) {
                nullRecords++;
                continue;
            }
            Object data = mod.getData();
            boolean modrinthSource = data instanceof ModrinthRemoteModRepository.Project
                    || data instanceof ModrinthRemoteModRepository.ProjectSearchResult;
            boolean supportedSource = isSupportedSearchResultData(data);
            boolean hasValidProjectIdentity = !(data instanceof ModrinthRemoteModRepository.ProjectSearchResult searchResult)
                    || searchResult.hasSearchIdentity();
            boolean hasVersionMetadata = !(data instanceof ModrinthRemoteModRepository.ProjectSearchResult searchResult)
                    || searchResult.hasVersionMetadata();
            if (!hasValidProjectIdentity) missingProjectIdentity++;
            if (!hasVersionMetadata) missingVersionMetadata++;
            if (data instanceof CurseAddon) {
                curseForgeRecords++;
            } else if (modrinthSource) {
                modrinthRecords++;
            } else {
                missingSource++;
            }
            boolean hasTitle = mod.getTitle() != null && !mod.getTitle().trim().isEmpty();
            boolean hasSlug = mod.getSlug() != null && !mod.getSlug().trim().isEmpty();
            if (!hasTitle) missingTitle++;
            if (!hasSlug) missingSlug++;
            if (!supportedSource || !hasValidProjectIdentity || !hasVersionMetadata || !hasTitle || !hasSlug) {
                continue;
            }
            valid.add(mod);
        }
        int rejected = results.size() - valid.size();
        if (rejected > 0) {
            Logging.LOG.log(Level.WARNING, "[MOD_DIAG] search_result_filter input=" + results.size()
                    + " kept=" + valid.size() + " rejected=" + rejected
                    + " nullRecords=" + nullRecords + " unsupportedOrMissingSource=" + missingSource
                    + " missingTitle=" + missingTitle + " missingSlug=" + missingSlug
                    + " missingProjectIdentity=" + missingProjectIdentity
                    + " missingVersionMetadata=" + missingVersionMetadata
                    + " curseForgeRecords=" + curseForgeRecords + " modrinthRecords=" + modrinthRecords);
        }
        return valid;
    }
    static boolean isSupportedSearchResultData(Object data) {
        return data instanceof CurseAddon
                || data instanceof ModrinthRemoteModRepository.Project
                || data instanceof ModrinthRemoteModRepository.ProjectSearchResult;
    }
    private RemoteModListAdapter createAdapter(ArrayList<RemoteMod> list) {
        return new RemoteModListAdapter(getContext(), this, list, mod -> {
            RemoteModInfoPage page = new RemoteModInfoPage(
                    getContext(), FCLPage.PAGE_ID_TEMP, this, mod, callback);
            UIManager.getInstance().getDownloadUI().showTempPage(page);
        });
    }
    /**
     * 恢复该模式上次的搜索结果（切换回时调用），不重新搜索；
     * 复用该模式缓存的 adapter 时不重建列表，避免 item 滑入动画重播
     */
    private void restoreResult() {
        if (searchState.failed) {
            // 恢复失败态：显示重试入口而不自动重搜（重试沿用上次搜索条件）
            setFailed();
            retrySearch = () -> search(searchState.userGameVersion, searchState.category, searchState.pageOffset, searchState.searchFilter, searchState.sortType);
            return;
        }
        setLoading(false);
        retry.setVisibility(View.GONE);
        pageOffset.set(searchState.pageOffset);
        pageCount.set(searchState.pageCount);
        adapter = searchState.adapter;
        if (adapter == null) {
            adapter = createAdapter(searchState.result);
            searchState.adapter = adapter;
        }
        // DownloadUI 被 ViewPager2 回收重建后 RecyclerView 是全新视图（无 LayoutManager），
        // 复用缓存的 adapter 时也要补上，否则列表不会渲染
        if (recyclerView.getLayoutManager() == null) {
            recyclerView.setLayoutManager(new LinearLayoutManager(getContext()));
        }
        recyclerView.setAdapter(adapter);
        // 复用缓存 adapter 时本地安装状态可能已变化，重新检测
        refreshInstalledState();
    }
    protected String getLocalizedCategoryIndent(CategoryIndented indented) {
        if (indented.category() == null) {
            return getContext().getString(R.string.curse_category_0);
        }
        StringBuilder result = new StringBuilder();
        result.append(StringUtils.repeats(' ', indented.indent() * 4));
        Object self = indented.category().self();
        boolean modrinth = self instanceof ModrinthRemoteModRepository.Category;
        String localized = getLocalizedCategory(indented.category().id(), modrinth);
        if (localized.startsWith("curse_category_") || localized.startsWith("modrinth_category_")) {
            // 未命中本地化，回退到平台原始名
            if (self instanceof CurseAddon.Category curseCategory) {
                result.append(curseCategory.name());
            } else if (self instanceof ModrinthRemoteModRepository.Category modrinthCategory) {
                result.append(modrinthCategory.name());
            }
        } else {
            result.append(localized);
        }
        return result.toString();
    }
    public void create() {
        binding = PageDownloadBinding.bind(getContentView());
        searchState = new ViewModelProvider(getActivity()).get(DownloadSearchViewModel.class).getState(getPageId());
        searchLayout = findViewById(R.id.search_layout);
        searchExtraPanel = findViewById(R.id.search_extra_panel);
        searchHeaderToggle = findViewById(R.id.toggle_search_header);
        searchHeaderToggle.setOnClickListener(view -> setSearchHeaderExpanded(!searchHeaderExpanded));
        ThemeEngine.getInstance().registerEvent(searchLayout, () -> searchLayout.setBackgroundTintList(new ColorStateList(new int[][]{{}}, new int[]{ThemeEngine.getInstance().getTheme().getLtColor()})));
        search = findViewById(R.id.search);
        search.setOnClickListener(this);
        aiSearch = findViewById(R.id.ai_search);
        chatgptPanel = findViewById(R.id.chatgpt_panel);
        chatgptPanel.setVisibility(View.GONE);
        aiSearch.setText("AI⌄");
        aiSearch.setOnClickListener(view -> {
            if (!searchHeaderExpanded) {
                setSearchHeaderExpanded(true);
            }
            boolean expand = chatgptPanel.getVisibility() != View.VISIBLE;
            chatgptPanel.setVisibility(expand ? View.VISIBLE : View.GONE);
            aiSearch.setText(expand ? "AI⌃" : "AI⌄");
        });
        FCLButton deepseekSearch = findViewById(R.id.deepseek_search);
        deepseekSearch.setOnClickListener(view -> openDeepSeekSearch());
        chatgptEntry = findViewById(R.id.chatgpt_entry);
        chatgptConnect = findViewById(R.id.chatgpt_node_connect);
        chatgptDisconnect = findViewById(R.id.chatgpt_node_disconnect);
        chatgptNodeStatus = findViewById(R.id.chatgpt_node_status);
        chatgptEntry.setOnClickListener(view -> openChatGPT());
        chatgptConnect.setOnClickListener(view -> new AlertDialog.Builder(getContext())
                .setTitle(R.string.chatgpt_node_warning_title)
                .setMessage(R.string.chatgpt_node_warning_message)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok, (dialog, which) -> beginChatGPTVpnConnection())
                .show());
        chatgptDisconnect.setOnClickListener(view -> {
            ChatGPTProxyManager.stop(getContext(), released -> {
                refreshChatGPTNodeStatus();
                String message = released ? getContext().getString(R.string.chatgpt_node_disconnected)
                        : "VPN 服务尚未完全释放，请再次尝试断开后再重连。";
                Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show();
            });
            refreshChatGPTNodeStatus();
        });
        chatgptNodeStatus.setOnClickListener(view -> showVpnDiagnostics());
        chatgptNodeStatus.setOnLongClickListener(view -> {
            copyVpnDiagnostics();
            return true;
        });
        getContentView().addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override
            public void onViewAttachedToWindow(View view) {
                refreshChatGPTNodeStatus();
            }
            @Override
            public void onViewDetachedFromWindow(View view) {
                // No action required when detached.
            }
        });
        refreshChatGPTNodeStatus();
        filterToggle = findViewById(R.id.toggle_filters);
        filterToggle.setOnClickListener(view -> expandSearchHeader());
        installModpack = findViewById(R.id.install_modpack);
        installModpack.setOnClickListener(this);
        translate = findViewById(R.id.translate);
        translate.setOnClickListener(this);
        nameEditText = findViewById(R.id.name);
        sourceText = findViewById(R.id.download_source_text);
        sourceSpinner = findViewById(R.id.download_source);
        gameVersionSpinner = findViewById(R.id.game_version);
        categorySpinner = findViewById(R.id.category);
        sortSpinner = findViewById(R.id.sort);
        listLayout = findViewById(R.id.list_layout);
        page = findViewById(R.id.page);
        next = findViewById(R.id.next);
        previous = findViewById(R.id.previous);
        first = findViewById(R.id.first);
        last = findViewById(R.id.last);
        recyclerView = findViewById(R.id.list);
        float density = getContext().getResources().getDisplayMetrics().density;
        searchHeaderExpandedHeight = searchLayout.getLayoutParams().height;
        searchHeaderCollapsedHeight = Math.round(52 * density);
        searchHeaderLastAppliedHeight = searchHeaderExpandedHeight;
        boolean headerExpanded = getContext().getSharedPreferences("syn_search_ui", Context.MODE_PRIVATE)
                .getBoolean("search_header_expanded", true);
        setSearchHeaderExpanded(headerExpanded);
        progressBar = findViewById(R.id.progress);
        retry = findViewById(R.id.retry);
        next.setOnClickListener(this);
        previous.setOnClickListener(this);
        first.setOnClickListener(this);
        last.setOnClickListener(this);
        retry.setOnClickListener(this);
        page.setOnClickListener(this);
        nameEditText.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEARCH) {
                search();
                return true;
            }
            return false;
        });
        nameEditText.setHint(supportChinese.get() ? getContext().getString(R.string.search_hint_chinese) : getContext().getString(R.string.search_hint_english));
        versionList.addAll(Arrays.stream(RemoteModRepository.DEFAULT_GAME_VERSIONS).collect(Collectors.toList()));
        versionList.add(0, "");
        gameVersionSpinner.setItems(versionList);
        gameVersionSpinner.setSelection(0);
        gameVersionSpinner.setOnItemSelectedListener((index, item) -> gameVersion.set(item));
        // 占位分类（switchType 时按模式重建：本地化模式为统一静态表，世界模式为动态 CF 分类树）
        categoryData.add(DownloadCategory.ALL);
        ArrayList<String> categoryStringList = categoryData.stream().map(this::categoryLabel).collect(Collectors.toCollection(ArrayList::new));
        categorySpinner.setItems(categoryStringList);
        categorySpinner.setSelection(0);
        category.set(categoryData.get(0));
        categorySpinner.setOnItemSelectedListener((index, item) -> category.set(categoryData.get(index)));
        downloadSource.addListener(sourceListener);
        ArrayList<String> sorts = new ArrayList<>();
        sorts.add(getContext().getString(R.string.curse_sort_popularity));
        sorts.add(getContext().getString(R.string.curse_sort_name));
        sorts.add(getContext().getString(R.string.curse_sort_date_created));
        sorts.add(getContext().getString(R.string.curse_sort_last_updated));
        sorts.add(getContext().getString(R.string.curse_sort_author));
        sorts.add(getContext().getString(R.string.curse_sort_total_downloads));
        // 条目为本地化文本，按下标映射到 SortType（顺序与枚举 values() 一致）
        sortSpinner.setItems(sorts);
        sortSpinner.setSelection(0);
        sortSpinner.setOnItemSelectedListener((index, item) -> sortType.set(RemoteModRepository.SortType.values()[index]));
        pageOffset.addListener(observable -> getActivity().runOnUiThread(() -> page.setText(getContext().getString(R.string.search_page_n, pageOffset.get() + 1, pageCount.get() == -1 ? "-" : pageCount.getValue().toString()))));
        pageCount.addListener(observable -> getActivity().runOnUiThread(() -> page.setText(getContext().getString(R.string.search_page_n, pageOffset.get() + 1, pageCount.get() == -1 ? "-" : pageCount.getValue().toString()))));
        // Mod 模式特有的加载器筛选
        List<String> modLoaderList = new ArrayList<>();
        modLoaderList.add(getContext().getString(R.string.curse_category_0));
        modLoaderList.add("Forge");
        modLoaderList.add("NeoForge");
        modLoaderList.add("Fabric");
        modLoaderList.add("Quilt");
        binding.modloader.setItems(modLoaderList);
        binding.modloader.setOnItemSelectedListener((index, item) -> applyModLoader(index));
    }
    private void applySearchHeaderHeight(int height) {
        if (height == searchHeaderLastAppliedHeight)
            return;
        android.view.ViewGroup.LayoutParams params = searchLayout.getLayoutParams();
        params.height = height;
        searchLayout.setLayoutParams(params);
        searchHeaderLastAppliedHeight = height;
    }
    private void setSearchHeaderExpanded(boolean expanded) {
        searchHeaderExpanded = expanded;
        searchExtraPanel.setVisibility(expanded ? View.VISIBLE : View.GONE);
        if (!expanded) {
            chatgptPanel.setVisibility(View.GONE);
            aiSearch.setText("AI⌄");
        }
        searchHeaderToggle.setText(expanded ? "收起" : "展开");
        searchHeaderToggle.setContentDescription(expanded ? "折叠搜索工具区" : "展开搜索工具区");
        applySearchHeaderHeight(expanded ? searchHeaderExpandedHeight : searchHeaderCollapsedHeight);
        getContext().getSharedPreferences("syn_search_ui", Context.MODE_PRIVATE)
                .edit().putBoolean("search_header_expanded", expanded).apply();
    }
    private void expandSearchHeader() {
        if (!searchHeaderExpanded) {
            setSearchHeaderExpanded(true);
        }
    }
    private void initHotSearches() {
        LinearLayoutCompat hotSearches = findViewById(R.id.hot_searches);
        if (hotSearches == null) return;
        hotSearches.removeAllViews();
        String[] queries = new String[] {
                "Sodium", "Iris Shaders", "Create", "JEI",
                "Xaero's Minimap", "Distant Horizons", "EMF", "ETF"
        };
        for (String query : queries) {
            FCLButton chip = new FCLButton(getContext());
            chip.setText(query);
            chip.setTextSize(12);
            chip.setSingleLine(true);
            chip.setPadding(14, 7, 14, 7);
            GradientDrawable background = new GradientDrawable();
            background.setShape(GradientDrawable.RECTANGLE);
            background.setCornerRadius(24 * getContext().getResources().getDisplayMetrics().density);
            background.setColor(0x1FFFFFFF);
            background.setStroke(Math.max(1, (int) getContext().getResources().getDisplayMetrics().density), 0x66FFFFFF);
            chip.setBackground(background);
            LinearLayoutCompat.LayoutParams params = new LinearLayoutCompat.LayoutParams(
                    LinearLayoutCompat.LayoutParams.WRAP_CONTENT,
                    LinearLayoutCompat.LayoutParams.WRAP_CONTENT);
            params.setMargins(0, 0, (int) (8 * getContext().getResources().getDisplayMetrics().density), 0);
            hotSearches.addView(chip, params);
            chip.setOnClickListener(view -> {
                nameEditText.setText(query);
                pageOffset.set(0);
                search();
            });
        }
    }
    private void openBingSearch() {
        String keyword = Objects.requireNonNull(nameEditText.getText()).toString().trim();
        if (keyword.isEmpty()) {
            Toast.makeText(getContext(), "请先输入资源名称", Toast.LENGTH_SHORT).show();
            return;
        }
        String resourceType;
        switch (pageId) {
            case PAGE_ID_DOWNLOAD_MODPACK:
                resourceType = "Minecraft modpack";
                break;
            case PAGE_ID_DOWNLOAD_RESOURCE_PACK:
                resourceType = "Minecraft resource pack";
                break;
            case PAGE_ID_DOWNLOAD_SHADER_PACK:
                resourceType = "Minecraft shader pack";
                break;
            case PAGE_ID_DOWNLOAD_WORLD:
                resourceType = "Minecraft world map";
                break;
            default:
                resourceType = "Minecraft mod";
                break;
        }
        String bingQuery = resourceType + " " + keyword
                + " (site:modrinth.com OR site:curseforge.com OR site:github.com)";
        Intent intent = new Intent(getActivity(), WebActivity.class);
        intent.putExtra("url", "https://www.bing.com/search?q=" + Uri.encode(bingQuery));
        getActivity().startActivity(intent);
    }
    /**
     * 将当前资源问题交给启动器内置的 DeepSeek 官方聊天网页。
     * 网页由 DeepSeek 负责登录与会话；启动器仅复制提示词，不读取或保存凭据。
     */
    private void openDeepSeekSearch() {
        String keyword = Objects.requireNonNull(nameEditText.getText()).toString().trim();
        if (keyword.isEmpty()) {
            Toast.makeText(getContext(), "请先输入资源名称", Toast.LENGTH_SHORT).show();
            return;
        }
        String resourceType;
        switch (pageId) {
            case PAGE_ID_DOWNLOAD_MODPACK:
                resourceType = "整合包";
                break;
            case PAGE_ID_DOWNLOAD_RESOURCE_PACK:
                resourceType = "资源包和材质包";
                break;
            case PAGE_ID_DOWNLOAD_SHADER_PACK:
                resourceType = "光影包";
                break;
            case PAGE_ID_DOWNLOAD_WORLD:
                resourceType = "世界地图";
                break;
            default:
                resourceType = "模组";
                break;
        }
        String prompt = "请使用联网搜索，帮我查找 Minecraft Java 版的" + resourceType + "「" + keyword + "」。"
                + "优先参考 Modrinth、CurseForge 和 GitHub 的官方项目页面；说明项目用途、支持的 Minecraft 版本和加载器，"
                + "并提供官方项目页及可信下载来源。对无法确认的信息请明确标注，不要编造。";
        ClipboardManager clipboard = (ClipboardManager) getContext()
                .getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText("DeepSeek 搜索问题", prompt));
        }
        Intent intent = new Intent(getActivity(), com.tungsten.fcl.activity.DeepSeekActivity.class);
        getActivity().startActivity(intent);
        Toast.makeText(getContext(),
                clipboard != null ? "搜索问题已复制，进入 DeepSeek 后粘贴即可" : "已打开 DeepSeek",
                Toast.LENGTH_LONG).show();
    }
    private void openChatGPT() {
        if (!ChatGPTProxyManager.isConnected(getContext())) {
            Toast.makeText(getContext(), R.string.chatgpt_node_required, Toast.LENGTH_LONG).show();
            return;
        }
        getContext().startActivity(new Intent(getContext(), ChatGPTActivity.class));
    }
    private void beginChatGPTVpnConnection() {
        if (ChatGPTProxyManager.isStopping(getContext())) {
            Toast.makeText(getContext(), "VPN 隧道仍在释放，请稍后再连接。", Toast.LENGTH_LONG).show();
            return;
        }
        if (TerracottaVPNService.isRunning()) {
            new AlertDialog.Builder(getContext())
                    .setTitle("VPN 正在被 EasyTier 使用")
                    .setMessage("Android 同一时间只能运行一个 VPN。继续后会先安全暂停 EasyTier；断开全局 VPN 后，需要你手动重新启动 EasyTier。是否继续？")
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton("暂停 EasyTier 并继续", (dialog, which) -> {
                        chatgptNodeStatus.setText(R.string.chatgpt_node_connecting);
                        chatgptConnect.setEnabled(false);
                        Terracotta.stopAndWaitForVpnHandoff(getContext(), stopped -> {
                            if (!stopped) {
                                chatgptConnect.setEnabled(true);
                                refreshChatGPTNodeStatus();
                                Toast.makeText(getContext(), "EasyTier 未能安全停止，已取消 VPN 切换。", Toast.LENGTH_LONG).show();
                                return;
                            }
                            requestChatGPTVpnPermission();
                        });
                    }).show();
        } else {
            requestChatGPTVpnPermission();
        }
    }
    private void requestChatGPTVpnPermission() {
        if (hasForeignVpnActive()) {
            chatgptConnect.setEnabled(true);
            refreshChatGPTNodeStatus();
            new AlertDialog.Builder(getContext())
                    .setTitle("检测到其他 VPN")
                    .setMessage("Android 同一时间只能运行一个 VPN。请先手动断开当前 VPN，再回来连接 FCL 全局 VPN。")
                    .setPositiveButton(android.R.string.ok, null)
                    .show();
            return;
        }
        if (!(getContext() instanceof FCLActivity)) {
            chatgptConnect.setEnabled(true);
            Toast.makeText(getContext(), "无法启动 Android VPN 授权界面。", Toast.LENGTH_LONG).show();
            return;
        }
        Intent permissionIntent = VpnService.prepare(getContext());
        if (permissionIntent == null) {
            startChatGPTNodeConnection();
            return;
        }
        ((FCLActivity) getContext()).startActivityForResult(permissionIntent, result -> {
            if (result.getResultCode() == Activity.RESULT_OK) {
                startChatGPTNodeConnection();
            } else {
                chatgptConnect.setEnabled(true);
                refreshChatGPTNodeStatus();
                Toast.makeText(getContext(), "VPN 授权被拒绝，未启动全局 VPN。", Toast.LENGTH_LONG).show();
            }
        });
    }
    private boolean hasForeignVpnActive() {
        if (ChatGPTProxyService.isServiceActive() || ChatGPTProxyService.isProxyCoreRunning()
                || TerracottaVPNService.isRunning() || ChatGPTProxyManager.isConnected(getContext())) return false;
        ConnectivityManager connectivity = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivity == null) return false;
        Network active = connectivity.getActiveNetwork();
        NetworkCapabilities capabilities = active == null ? null : connectivity.getNetworkCapabilities(active);
        return capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
    }
    private void startChatGPTNodeConnection() {
        chatgptNodeStatus.setText(R.string.chatgpt_node_connecting);
        chatgptConnect.setEnabled(false);
        ChatGPTProxyManager.connect(getContext(), message -> {
            chatgptConnect.setEnabled(true);
            refreshChatGPTNodeStatus();
            Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show();
        });
    }
    private void refreshChatGPTNodeStatus() {
        if (chatgptNodeStatus == null) return;
        if (ChatGPTProxyManager.isStopping(getContext())) {
            chatgptNodeStatus.setText("正在释放全局 VPN 隧道…");
            chatgptConnect.setEnabled(false);
            chatgptDisconnect.setEnabled(true);
            return;
        }
        if (ChatGPTProxyManager.isConnecting(getContext())) {
            chatgptNodeStatus.setText("全局 VPN 正在连接或检测节点…");
            chatgptConnect.setEnabled(false);
            chatgptDisconnect.setEnabled(true);
            return;
        }
        boolean connected = ChatGPTProxyManager.isConnected(getContext());
        if (connected) {
            String report = ChatGPTProxyManager.getConnectionReport(getContext());
            String connectedText = report.isEmpty()
                    ? getContext().getString(R.string.chatgpt_node_connected)
                    : getContext().getString(R.string.chatgpt_node_connected) + " · " + report;
            chatgptNodeStatus.setText(connectedText + " · 点击查看 VPN 诊断");
        } else {
            chatgptNodeStatus.setText(getContext().getString(R.string.chatgpt_node_disconnected)
                    + " · 点击查看 VPN 诊断");
        }
        chatgptConnect.setEnabled(true);
        chatgptDisconnect.setEnabled(true);
    }
    private void copyVpnDiagnostics() {
        String diagnostics = ChatGPTProxyService.readDiagnostics(getContext());
        ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText("FCL VPN diagnostics", diagnostics));
            Toast.makeText(getContext(), R.string.message_copy, Toast.LENGTH_SHORT).show();
        }
    }
    private void showVpnDiagnostics() {
        String diagnostics = ChatGPTProxyService.readDiagnostics(getContext());
        ChatGPTProxyService.recordDiagnostic(getContext(), "diagnostics.center.open", "");
        new AlertDialog.Builder(getContext())
                .setTitle("VPN 诊断中心")
                .setMessage(diagnostics.length() > 9000 ? diagnostics.substring(diagnostics.length() - 9000) : diagnostics)
                .setPositiveButton("分享日志", (dialog, which) -> {
                    Intent share = new Intent(Intent.ACTION_SEND);
                    share.setType("text/plain");
                    share.putExtra(Intent.EXTRA_SUBJECT, "FCL VPN diagnostics");
                    share.putExtra(Intent.EXTRA_TEXT, ChatGPTProxyService.readDiagnostics(getContext()));
                    getContext().startActivity(Intent.createChooser(share, "分享 VPN 诊断日志"));
                })
                .setNegativeButton("复制日志", (dialog, which) -> copyVpnDiagnostics())
                .setNeutralButton("关闭", null)
                .show();
    }
    /**
     * 应用加载器筛选（记录搜索状态并映射枚举；模式恢复时也会调用以同步选中值）
     */
    private void applyModLoader(int position) {
        searchState.modLoaderPosition = position;
        switch (position) {
            case 1:
                selectedModLoader = ModLoaderType.FORGE;
                break;
            case 2:
                selectedModLoader = ModLoaderType.NEO_FORGED;
                break;
            case 3:
                selectedModLoader = ModLoaderType.FABRIC;
                break;
            case 4:
                selectedModLoader = ModLoaderType.QUILT;
                break;
            default:
                selectedModLoader = null;
                break;
        }
    }
    /**
     * 下载到当前选中游戏目录的指定子目录（版本未选中时落到根目录）
     */
    private void download(Context context, RemoteMod.Version file, String subdirectoryName) {
        Profile profile = Profiles.getSelectedProfile();
        String version = profile.getSelectedVersion();
        Path runDirectory = version != null && profile.getRepository().hasVersion(version) ? profile.getRepository().getRunDirectory(version).toPath() : profile.getRepository().getBaseDirectory().toPath();
        Path modsDirectory = runDirectory.resolve(subdirectoryName);
        ModManager modManager = version == null ? null : profile.getRepository().getModManager(version);
        DownloadAddonDialog dialog = new DownloadAddonDialog(context, file.file().filename(), name -> {
            Path dest = modsDirectory.resolve(name);
            FileDownloadTask fileTask = new FileDownloadTask(NetworkUtils.toURL(file.file().url()), dest.toFile(), file.file().getIntegrityCheck());
            fileTask.setName(file.name());
            long resourceFlowId = ResourceFlowDiagnostics.flowIdFor(file);
            fileTask.setDiagnosticFlowId(resourceFlowId);
            long downloadStartedNanos = System.nanoTime();
            LOG.info("[RESOURCE_FLOW_DIAG] install_download_submitted flowId=" + resourceFlowId + " projectId=" + file.modid() + " filename=" + file.file().filename());
            Task<Void> downloadTask = Task.composeAsync(() -> fileTask);
            TaskExecutor executor = downloadTask.whenComplete(Schedulers.androidUIThread(), exception -> {
                    if (exception != null) {
                        LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] install_download_failed flowId=" + resourceFlowId + " projectId=" + file.modid() + " error=" + ResourceFlowDiagnostics.errorType(exception) + " elapsed=" + ResourceFlowDiagnostics.elapsed(downloadStartedNanos), exception);
                        if (exception instanceof CancellationException) {
                            Toast.makeText(context, context.getString(R.string.message_cancelled), Toast.LENGTH_SHORT).show();
                        } else {
                            FCLAlertDialog.Builder builder = new FCLAlertDialog.Builder(context);
                            builder.setAlertLevel(FCLAlertDialog.AlertLevel.ALERT);
                            builder.setCancelable(false);
                            builder.setTitle(context.getString(R.string.install_failed_downloading));
                            builder.setMessage(DownloadProviders.localizeErrorMessage(context, exception));
                            builder.setNegativeButton(context.getString(com.tungsten.fcl.R.string.dialog_positive), null);
                            builder.create().show();
                        }
                    } else {
                        LOG.info("[RESOURCE_FLOW_DIAG] install_download_success flowId=" + resourceFlowId + " projectId=" + file.modid() + " elapsed=" + ResourceFlowDiagnostics.elapsed(downloadStartedNanos));
                        Toast.makeText(context, context.getString(R.string.install_success), Toast.LENGTH_SHORT).show();
                        refreshInstalledState();
                        notifyModsChanged(modManager, modsDirectory, dest);
                    }
                }).executor();
                DownloadManager.submit(name, fileTask, executor);
                executor.start();
        });
        dialog.show();
    }
    /**
     * 一键下载：后台解析该模组的全部 REQUIRED 前置闭包（含传递依赖、防循环），
     * 解析完成后主模组与所有前置一起加入下载队列；
     * 不弹命名对话框，直接使用原始文件名；解析失败的前置跳过并提示数量。
     * 本地 mods 目录已安装的模组（含本体）通过当前下载源的反查接口去重跳过。
     */
    public void downloadWithDependencies(Context context, Profile profile, @Nullable String version, RemoteMod.Version file, String subdirectoryName) {
        if (version == null) version = profile.getSelectedVersion();
        Path runDirectory = profile.getRepository().hasVersion(version) ? profile.getRepository().getRunDirectory(version).toPath() : profile.getRepository().getBaseDirectory().toPath();
        Path modsDirectory = runDirectory.resolve(subdirectoryName);
        ModManager modManager = profile.getRepository().getModManager(version);
        final long resourceFlowId = ResourceFlowDiagnostics.flowIdFor(file);
        final long dependencyStartedNanos = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] dependency_resolution_begin flowId=" + resourceFlowId + " projectId=" + file.modid());
        Toast.makeText(context, context.getString(R.string.mods_dependency_resolving), Toast.LENGTH_SHORT).show();
        // 前置的兼容性以所选模组版本自身的 gameVersions / loaders 为准，解析完一起入队；
        // 本体已安装时跳过本体，前置仍会安装
        Task.supplyAsync(() -> {
            ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
            try {
                return ModDependenciesResolver.resolve(file, modsDirectory, file.self().getType().getRemoteModRepository());
            } finally {
                ResourceFlowDiagnostics.clearFlowId();
            }
        }).whenComplete(Schedulers.androidUIThread(), (result, exception) -> {
                    if (exception != null || result == null) {
                        LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] dependency_resolution_failed flowId=" + resourceFlowId + " error=" + ResourceFlowDiagnostics.errorType(exception) + " elapsed=" + ResourceFlowDiagnostics.elapsed(dependencyStartedNanos), exception);
                        return;
                    }
                    for (ModDependenciesResolver.ResolvedDependency dep : result.dependencies()) ResourceFlowDiagnostics.associate(dep.version(), resourceFlowId);
                    LOG.info("[RESOURCE_FLOW_DIAG] dependency_resolution_complete flowId=" + resourceFlowId + " rootInstalled=" + result.rootInstalled() + " dependencies=" + result.dependencies().size() + " installedSkipped=" + result.installedSkipped() + " failed=" + result.failedTitles().size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(dependencyStartedNanos));
                    if (!result.rootInstalled()) {
                        submitModDownload(context, file.file().filename(), file, modsDirectory, modManager);
                    } else {
                        Toast.makeText(context, context.getString(R.string.mods_already_installed), Toast.LENGTH_SHORT).show();
                    }
                    for (ModDependenciesResolver.ResolvedDependency dep : result.dependencies()) {
                        submitModDownload(context, dep.version().file().filename(), dep.version(), modsDirectory, modManager);
                    }
                    if (result.installedSkipped() > 0) {
                        Toast.makeText(context, context.getString(R.string.mods_installed_skipped_note, result.installedSkipped()), Toast.LENGTH_SHORT).show();
                    }
                    if (!result.failedTitles().isEmpty()) {
                        Toast.makeText(context, context.getString(R.string.mods_dependency_skipped_note, result.failedTitles().size()), Toast.LENGTH_SHORT).show();
                    }
                }).start();
    }
    /** 提交单个模组文件到下载队列：队列标题与保存文件均使用原始文件名；成功完成后刷新安装状态 */
    private void submitModDownload(Context context, String filename, RemoteMod.Version version, Path modsDirectory, ModManager modManager) {
        Path dest = modsDirectory.resolve(filename);
        FileDownloadTask fileTask = new FileDownloadTask(NetworkUtils.toURL(version.file().url()), dest.toFile(), version.file().getIntegrityCheck());
        fileTask.setName(filename);
        long resourceFlowId = ResourceFlowDiagnostics.flowIdFor(version);
        fileTask.setDiagnosticFlowId(resourceFlowId);
        long downloadStartedNanos = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] queue_download_submitted flowId=" + resourceFlowId + " projectId=" + version.modid() + " filename=" + filename);
        Task<Void> downloadTask = Task.composeAsync(() -> fileTask);
        TaskExecutor executor = downloadTask.whenComplete(Schedulers.androidUIThread(), exception -> {
            if (exception != null) LOG.log(Level.WARNING, "[RESOURCE_FLOW_DIAG] queue_download_failed flowId=" + resourceFlowId + " projectId=" + version.modid() + " error=" + ResourceFlowDiagnostics.errorType(exception) + " elapsed=" + ResourceFlowDiagnostics.elapsed(downloadStartedNanos), exception);
            else LOG.info("[RESOURCE_FLOW_DIAG] queue_download_success flowId=" + resourceFlowId + " projectId=" + version.modid() + " elapsed=" + ResourceFlowDiagnostics.elapsed(downloadStartedNanos));
            if (exception != null && !(exception instanceof CancellationException)) {
                FCLAlertDialog.Builder builder = new FCLAlertDialog.Builder(context);
                builder.setAlertLevel(FCLAlertDialog.AlertLevel.ALERT);
                builder.setCancelable(false);
                builder.setTitle(context.getString(R.string.install_failed_downloading));
                builder.setMessage(DownloadProviders.localizeErrorMessage(context, exception));
                builder.setNegativeButton(context.getString(com.tungsten.fcl.R.string.dialog_positive), null);
                builder.create().show();
            } else if (exception == null) {
                refreshInstalledState();
                notifyModsChanged(modManager, modsDirectory, dest);
            }
        }).executor();
        DownloadManager.submit(filename, fileTask, executor);
        executor.start();
    }
    /**
     * 模组文件落地后：同步进 ModManager 缓存并登记目录快照（避免下次 getMods 因快照失配
     * 触发全量重扫），同时经 ModsChanged tick 流驱动模组管理页自动重载；
     * 下载目录不是该版本的 mods 目录（如资源包目录）时跳过
     */
    private void notifyModsChanged(@Nullable ModManager modManager, Path modsDirectory, Path dest) {
        if (modManager == null || !modsDirectory.equals(modManager.getModsDirectory())) return;
        Schedulers.io().execute(() -> {
            try {
                modManager.registerModFile(dest);
            } catch (IOException e) {
                Logging.LOG.log(Level.WARNING, "Failed to sync downloaded mod file " + dest, e);
            }
        });
        // 逐文件通知（一键含前置/收藏批量共用 submitModDownload 入口），300ms debounce 收敛
        ModsChanged.notifyChanged();
    }
    /** 批量下载计划：去重后待入队的文件、因已安装跳过的模组数、解析失败的模组名 */
    public record BatchDownloadPlan(List<RemoteMod.Version> toSubmit, int installedSkipped, List<String> failedTitles) {}
    /** 批量下载入队完成回调（UI 线程）：queuedCount 为实际入队文件数 */
    public interface BatchDownloadCallback {
        void onQueued(int queuedCount, int installedSkipped, int failedCount);
    }
    /**
     * 批量一键下载：逐个解析 REQUIRED 前置闭包，全部文件按文件名去重后统一入队；
     * 已安装的本体/前置跳过；完成后在 UI 线程回调入队统计。
     * 解析阶段本身作为下载面板条目展示（带逐模组进度），解析完成后条目移除、下载任务入列
     */
    public void downloadModsBatch(Context context, Profile profile, @Nullable String version, List<RemoteMod.Version> files, String subdirectoryName, @Nullable BatchDownloadCallback callback) {
        if (version == null) version = profile.getSelectedVersion();
        Path runDirectory = profile.getRepository().hasVersion(version) ? profile.getRepository().getRunDirectory(version).toPath() : profile.getRepository().getBaseDirectory().toPath();
        Path modsDirectory = runDirectory.resolve(subdirectoryName);
        ModManager modManager = profile.getRepository().getModManager(version);
        Task<BatchDownloadPlan> resolveTask = new Task<BatchDownloadPlan>() {
            @Override
            public void execute() throws Exception {
                List<RemoteMod.Version> toSubmit = new ArrayList<>();
                Set<String> queued = new HashSet<>();
                int installedSkipped = 0;
                List<String> failedTitles = new ArrayList<>();
                updateProgress(0, files.size());
                for (int index = 0; index < files.size(); index++) {
                    RemoteMod.Version file = files.get(index);
                    try {
                        ModDependenciesResolver.Result result = ModDependenciesResolver.resolve(file, modsDirectory, file.self().getType().getRemoteModRepository());
                        if (!result.rootInstalled() && queued.add(file.file().filename())) {
                            toSubmit.add(file);
                        } else if (result.rootInstalled()) {
                            installedSkipped++;
                        }
                        for (ModDependenciesResolver.ResolvedDependency dep : result.dependencies()) {
                            if (queued.add(dep.version().file().filename())) {
                                toSubmit.add(dep.version());
                            }
                        }
                        failedTitles.addAll(result.failedTitles());
                    } catch (Exception e) {
                        failedTitles.add(file.name());
                    }
                    updateProgress(index + 1, files.size());
                }
                setResult(new BatchDownloadPlan(toSubmit, installedSkipped, failedTitles));
            }
        };
        TaskExecutor executor = resolveTask.whenComplete(Schedulers.androidUIThread(), (plan, exception) -> {
            if (exception != null || plan == null) {
                if (callback != null) callback.onQueued(0, 0, files.size());
                return;
            }
            for (RemoteMod.Version file : plan.toSubmit()) {
                submitModDownload(context, file.file().filename(), file, modsDirectory, modManager);
            }
            if (callback != null) callback.onQueued(plan.toSubmit().size(), plan.installedSkipped(), plan.failedTitles().size());
        }).executor();
        DownloadManager.submit(context.getString(R.string.mods_batch_resolving), resolveTask, executor);
        executor.start();
    }
    /**
     * 本地已安装模组变化后刷新列表"已安装"标记（adapter 内部有变化检测，重复调用无害）
     */
    private void refreshInstalledState() {
        if (adapter != null) {
            adapter.refreshInstalledState();
        }
    }
    @Override
    public void onClick(View v) {
        if (v == search) {
            pageOffset.set(0);
            search();
        }
        if (v == installModpack) {
            Versions.importModpack(getContext());
        }
        if (v == translate) {
            showTranslationDialog();
        }
        if (v == next && pageCount.get() > 1 && pageOffset.get() < pageCount.get() - 1) {
            pageOffset.set(pageOffset.get() + 1);
            search();
        }
        if (v == previous && pageOffset.get() > 0) {
            pageOffset.set(pageOffset.get() - 1);
            search();
        }
        if (v == first && pageCount.get() != 0 && pageCount.get() != -1) {
            pageOffset.set(0);
            search();
        }
        if (v == last && pageCount.get() != 0 && pageCount.get() != -1) {
            pageOffset.set(pageCount.get() - 1);
            search();
        }
        if (v == retry && retrySearch != null) {
            retrySearch.run();
        }
        if (v == page && pageCount.get() != 0 && pageCount.get() != -1) {
            new EditDialog(getContext(), s -> {
                try {
                    int i = Integer.parseInt(s);
                    if (i <= 0) {
                        i = 1;
                    } else if (i > pageCount.get()) {
                        i = pageCount.get();
                    }
                    pageOffset.set(i - 1);
                    search();
                } catch (Throwable ignore) {
                }
            }).show();
        }
    }
    public RemoteModRepository getRepository() {
        return repository;
    }
    DownloadProvider getSearchDownloadProviderForRemoteVersions() {
        return automaticSearchDownloadProvider;
    }
    private record CategoryIndented(int indent, RemoteModRepository.Category category) {
    }
    /** 一次搜索的产物：结果条目、总页数与可选的部分失败提示（聚合模式单源失败时非空） */
    private record SearchOutcome(ArrayList<RemoteMod> mods, int totalPages, String partialWarning) {
        SearchOutcome withMods(ArrayList<RemoteMod> mods) {
            return new SearchOutcome(mods, totalPages, partialWarning);
        }
    }
    private static void resolveCategory(RemoteModRepository.Category category, int indent, List<CategoryIndented> result) {
        result.add(new CategoryIndented(indent, category));
        for (RemoteModRepository.Category subcategory : category.subcategories()) {
            resolveCategory(subcategory, indent + 1, result);
        }
    }
    /**
     * 世界模式：异步加载 CurseForge 分类树并恢复选中（世界无 Modrinth 源，不参与统一分类表）
     */
    private void refreshCategory(boolean search) {
        int refreshPageId = pageId;
        final long categoryDiagnosticId = WorldSearchDiagnostics.nextRequestId();
        final long categoryFlowId = ResourceFlowDiagnostics.nextFlowId();
        final long categoryStartedNanos = System.nanoTime();
        LOG.info("[RESOURCE_FLOW_DIAG] categories_begin flowId=" + categoryFlowId + " mode=" + refreshPageId);
        Task.supplyAsync(() -> {
                    ResourceFlowDiagnostics.bindFlowId(categoryFlowId);
                    WorldSearchDiagnostics.bindRequestId(categoryDiagnosticId);
                    try {
                    ArrayList<RemoteModRepository.Category> loaded = new ArrayList<>();
                    try {
                        Stream<RemoteModRepository.Category> categories;
                        if (repository instanceof CurseForgeRemoteModRepository curseForgeRepository) {
                            categories = curseForgeRepository.getCategories(automaticSearchDownloadProvider);
                        } else {
                            categories = repository.getCategories();
                        }
                        try (Stream<RemoteModRepository.Category> stream = categories) {
                            stream.forEach(loaded::add);
                        }
                    } catch (IOException e) {
                        // Keep the "All" category available so a transient category API outage
                        // cannot leave the world page with an empty/uninitialized selector.
                        LOG.log(Level.WARNING, "[WORLD_DIAG] category_load_failed requestId=" + categoryDiagnosticId
                                + " mode=" + refreshPageId
                                + " error=" + WorldSearchDiagnostics.errorSummary(e)
                                + "; continuing with the All category", e);
                    }
                    LOG.info("[RESOURCE_FLOW_DIAG] categories_loaded flowId=" + categoryFlowId + " count=" + loaded.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(categoryStartedNanos));
                    return loaded;
                    } finally {
                        WorldSearchDiagnostics.clearRequestId();
                        ResourceFlowDiagnostics.clearFlowId();
                    }
                })
                .thenAcceptAsync(Schedulers.androidUIThread(), categories -> {
                    // 模式已切换时跳过过期回调，避免旧模式分类覆盖当前页面
                    if (refreshPageId != pageId) {
                        LOG.warning("[RESOURCE_FLOW_DIAG] categories_response_dropped flowId=" + categoryFlowId + " requestMode=" + refreshPageId + " currentMode=" + pageId);
                        return;
                    }
                    ArrayList<CategoryIndented> result = new ArrayList<>();
                    result.add(new CategoryIndented(0, null));
                    for (RemoteModRepository.Category category : categories) {
                        resolveCategory(category, 0, result);
                    }
            categoryData.clear();
            categoryData.addAll(result);
            ArrayList<String> resultStr = result.stream().map(this::getLocalizedCategoryIndent).collect(Collectors.toCollection(ArrayList::new));
            categorySpinner.setItems(resultStr);
            LOG.info("[WORLD_DIAG] category_ui_ready requestId=" + categoryDiagnosticId
                    + " itemCount=" + result.size());
            LOG.info("[RESOURCE_FLOW_DIAG] categories_rendered flowId=" + categoryFlowId + " itemCount=" + result.size() + " elapsed=" + ResourceFlowDiagnostics.elapsed(categoryStartedNanos));
            categorySpinner.setSelection(0);
            category.set(result.get(0));
            // 恢复该模式上次的分类筛选（分类列表就绪后）
            if (searchState.category != null) {
                for (int i = 1; i < result.size(); i++) {
                    if (searchState.category.equals(result.get(i).category())) {
                        categorySpinner.setSelection(i);
                        category.set(result.get(i));
                        break;
                    }
                }
            }
            if (search) search();
        }).start();
    }
    protected void showTranslationDialog() {
        new TranslationDialog(getContext(), repository, s -> {
            nameEditText.setText(s);
            search();
            return Unit.INSTANCE;
        }).show();
    }
    /**
     * 按分类 id 查本地化名：modrinth 为 true 时用 Modrinth 键前缀（资源包分类名中的 "+" 需去除），否则用 CurseForge 键前缀。
     * 未命中本地化串时回退原始 slug，避免把资源键名（如 modrinth_category_xxx）直接渲染到条目标签上
     */
    private String getLocalizedCategory(String category, boolean modrinth) {
        String key = modrinth
                ? "modrinth_category_" + category.replace("-", "_")
                : "curse_category_" + category;
        if (modrinth && pageId == PAGE_ID_DOWNLOAD_RESOURCE_PACK) {
            key = key.replaceAll("\\+", "");
        }
        String localized = AndroidUtilKt.getLocalizedText(getContext(), key);
        return localized.equals(key) ? category : localized;
    }
    protected String getLocalizedCategory(RemoteMod mod, String category) {
        boolean modrinth = !(mod.getData() instanceof CurseAddon);
        return getLocalizedCategory(category, modrinth);
    }
    /**
     * 打开条目详情页（不改下载源选择，供收藏页等外部入口跳转）；
     * 调用前需确保页面模式与条目类别一致（见 switchType），保证下载回调落到正确目录
     */
    public void openModDetail(RemoteMod mod) {
        LOG.info("[MOD_DIAG] detail_open_requested project=" + (mod == null ? "<null>" : mod.getSlug())
                + " dataType=" + (mod == null || mod.getData() == null ? "<null>" : mod.getData().getClass().getName())
                + " mode=" + pageId);
        RemoteModInfoPage page = new RemoteModInfoPage(getContext(), FCLPage.PAGE_ID_TEMP, this, mod, callback);
        UIManager.getInstance().getDownloadUI().showTempPage(page);
    }
    public void jumpToModPage(RemoteMod mod) {
        LOG.info("[MOD_DIAG] detail_open_from_search project=" + (mod == null ? "<null>" : mod.getSlug())
                + " dataType=" + (mod == null || mod.getData() == null ? "<null>" : mod.getData().getClass().getName())
                + " mode=" + pageId);
        String source = mod.getData() instanceof CurseAddon
                ? getContext().getString(R.string.mods_curseforge)
                : getContext().getString(R.string.mods_modrinth);
        sourceSpinner.setSelection(sourceIndexOf(source));
        downloadSource.set(source);
        RemoteModInfoPage page = new RemoteModInfoPage(getContext(), FCLPage.PAGE_ID_TEMP, this, mod, callback);
        UIManager.getInstance().getDownloadUI().showTempPage(page);
    }
}
