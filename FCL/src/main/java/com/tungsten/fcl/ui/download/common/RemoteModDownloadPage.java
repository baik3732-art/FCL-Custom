package com.tungsten.fcl.ui.download.common;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.drawable.ColorDrawable;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ListView;
import android.widget.ScrollView;
import android.widget.Toast;

import com.tungsten.fcl.R;
import com.tungsten.fcl.setting.Profiles;
import com.tungsten.fcl.ui.UIManager;
import com.mio.util.AndroidUtilKt;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.task.Schedulers;
import com.tungsten.fclcore.task.Task;
import com.tungsten.fclcore.util.Lang;
import com.tungsten.fclcore.util.Pair;
import com.tungsten.fcllibrary.component.theme.ThemeEngine;
import com.tungsten.fcllibrary.component.ui.FCLPage;
import com.tungsten.fcllibrary.component.view.FCLButton;
import com.tungsten.fcllibrary.component.view.FCLImageButton;
import com.tungsten.fcllibrary.component.view.FCLLinearLayout;
import com.tungsten.fcllibrary.component.view.FCLProgressBar;
import com.tungsten.fcllibrary.component.view.FCLTextView;
import com.tungsten.fcllibrary.util.ConvertUtils;

import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Objects;

public class RemoteModDownloadPage extends FCLPage implements View.OnClickListener {

    public static final EnumMap<RemoteMod.DependencyType, String> STRING_ID_KEY = new EnumMap<>(Lang.mapOf(
            Pair.pair(RemoteMod.DependencyType.EMBEDDED, "mods_dependency_embedded"),
            Pair.pair(RemoteMod.DependencyType.OPTIONAL, "mods_dependency_optional"),
            Pair.pair(RemoteMod.DependencyType.REQUIRED, "mods_dependency_required"),
            Pair.pair(RemoteMod.DependencyType.TOOL, "mods_dependency_tool"),
            Pair.pair(RemoteMod.DependencyType.INCLUDE, "mods_dependency_include"),
            Pair.pair(RemoteMod.DependencyType.INCOMPATIBLE, "mods_dependency_incompatible"),
            Pair.pair(RemoteMod.DependencyType.BROKEN, "mods_dependency_broken")
    ));

    private final RemoteMod.Version modVersion;
    private final RemoteModVersionPage.DownloadCallback callback;
    private final RemoteModVersionPage lastPage;
    private final DownloadPage downloadPage;
    private final long resourceFlowId;

    private FCLTextView name;
    private FCLTextView tag;
    private FCLTextView date;
    private ScrollView dependencyLayout;
    private FCLLinearLayout dependencyContainer;
    private FCLProgressBar progressBar;
    private FCLImageButton retry;
    private FCLButton download;
    private FCLButton saveAs;
    private FCLButton downloadAll;
    private FCLButton back;

    public RemoteModDownloadPage(Context context, int id, RemoteMod.Version modVersion, RemoteModVersionPage.DownloadCallback callback, RemoteModVersionPage lastPage, DownloadPage downloadPage) {
        super(context, id, R.layout.page_download_addon);
        this.modVersion = modVersion;
        this.callback = callback;
        this.lastPage = lastPage;
        this.downloadPage = downloadPage;
        this.resourceFlowId = ResourceFlowDiagnostics.flowIdFor(modVersion);
        com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependency_page_open flowId=" + resourceFlowId + " projectId=" + modVersion.modid() + " version=" + modVersion.name() + " declaredDependencies=" + (modVersion.dependencies() == null ? -1 : modVersion.dependencies().size()));

        create();

        // 原 onStart 逻辑：页面构造即填充内容并加载依赖
        name.setText(modVersion.name());
        tag.setText(ModVersionAdapter.getTag(getContext(), modVersion));
        date.setText(ModVersionAdapter.FORMATTER.format(modVersion.datePublished()));

        loadDependencies(modVersion);
    }

    private void loadDependencies(RemoteMod.Version version) {
        setLoading(true, false);
        final long startedNanos = System.nanoTime();
        com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependencies_begin flowId=" + resourceFlowId + " projectId=" + version.modid());
        Task.supplyAsync(() -> {
            ResourceFlowDiagnostics.bindFlowId(resourceFlowId);
            try {
            EnumMap<RemoteMod.DependencyType, List<RemoteMod>> dependencies = new EnumMap<>(RemoteMod.DependencyType.class);
            for (RemoteMod.Dependency dependency : version.dependencies()) {
                if (dependency.getType() == RemoteMod.DependencyType.INCOMPATIBLE || dependency.getType() == RemoteMod.DependencyType.BROKEN) {
                    continue;
                }

                if (!dependencies.containsKey(dependency.getType())) {
                    List<RemoteMod> list = new ArrayList<>();
                    dependencies.put(dependency.getType(), list);
                }
                Objects.requireNonNull(dependencies.get(dependency.getType())).add(dependency.load());
            }

            return dependencies;
            } finally {
                ResourceFlowDiagnostics.clearFlowId();
            }
        }).whenComplete(Schedulers.androidUIThread(), (result, exception) -> {
            // A failed task supplies a null result. Check the exception before dereferencing it,
            // otherwise the callback itself throws and the retry UI is never shown.
            if (exception == null && result != null) {
                int dependencyCount = result.values().stream().mapToInt(List::size).sum();
                result.values().forEach(values -> ResourceFlowDiagnostics.associateAll(values, resourceFlowId));
                com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependencies_success flowId=" + resourceFlowId + " groups=" + result.size() + " count=" + dependencyCount + " elapsed=" + ResourceFlowDiagnostics.elapsed(startedNanos));
                setLoading(false, !result.isEmpty());
                if (!result.isEmpty()) {
                    loadDependencyList(result);
                }
            } else {
                com.tungsten.fclcore.util.Logging.LOG.log(java.util.logging.Level.WARNING, "[RESOURCE_FLOW_DIAG] dependencies_failed flowId=" + resourceFlowId + " error=" + ResourceFlowDiagnostics.errorType(exception) + " elapsed=" + ResourceFlowDiagnostics.elapsed(startedNanos), exception);
                setLoading(false, false);
                setFailed();
                Toast.makeText(getContext(), getContext().getString(R.string.download_failed_refresh), Toast.LENGTH_SHORT).show();
            }
        }).start();
    }

    private void loadDependencyList(EnumMap<RemoteMod.DependencyType, List<RemoteMod>> dependencies) {
        dependencyContainer.removeAllViews();
        for (RemoteMod.DependencyType type : dependencies.keySet()) {
            View split = new View(getContext());
            split.setBackgroundColor(getContext().getColor(android.R.color.darker_gray));
            if (type != dependencies.keySet().toArray()[0]) {
                View preSplit = new View(getContext());
                preSplit.setBackgroundColor(getContext().getColor(android.R.color.darker_gray));
                dependencyContainer.addView(preSplit, ViewGroup.LayoutParams.MATCH_PARENT, ConvertUtils.dip2px(getContext(), 1));
            }
            String text = AndroidUtilKt.getLocalizedText(getContext(), STRING_ID_KEY.get(type));
            FCLTextView textView = new FCLTextView(getContext());
            int padding = ConvertUtils.dip2px(getContext(), 10);
            textView.setPadding(padding, padding, padding, padding);
            textView.setText(text);
            textView.setAutoTint(true);
            textView.setSingleLine(true);
            textView.setTextColor(ThemeEngine.getInstance().getTheme().getAutoTint());
            dependencyContainer.addView(textView, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            dependencyContainer.addView(split, ViewGroup.LayoutParams.MATCH_PARENT, ConvertUtils.dip2px(getContext(), 1));
            ListView listView = new ListView(getContext());
            listView.setDivider(new ColorDrawable(getContext().getColor(android.R.color.darker_gray)));
            listView.setDividerHeight(ConvertUtils.dip2px(getContext(), 1));
            DependencyAdapter adapter = new DependencyAdapter(getContext(), downloadPage, dependencies.get(type), mod -> {
                RemoteModInfoPage page = new RemoteModInfoPage(getContext(), FCLPage.PAGE_ID_TEMP, downloadPage, mod, callback);
                UIManager.getInstance().getDownloadUI().showTempPage(page);
            });
            listView.setAdapter(adapter);
            com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependency_group_rendered flowId=" + resourceFlowId + " type=" + type + " count=" + adapter.getCount());
            dependencyContainer.addView(listView, ViewGroup.LayoutParams.MATCH_PARENT, getListViewHeight(listView));
        }
    }

    private int getListViewHeight(ListView listView) {
        int count = listView.getAdapter().getCount();
        View view = listView.getAdapter().getView(0, null, listView);
        view.measure(0, 0);
        return (view.getMeasuredHeight() * count) + (listView.getDividerHeight() * (count - 1));
    }

    private void create() {
        name = findViewById(R.id.name);
        tag = findViewById(R.id.tag);
        date = findViewById(R.id.date);
        dependencyLayout = findViewById(R.id.dependency_layout);
        dependencyContainer = findViewById(R.id.dependency_container);
        progressBar = findViewById(R.id.progress);
        retry = findViewById(R.id.retry);
        download = findViewById(R.id.download);
        saveAs = findViewById(R.id.save_as);
        downloadAll = findViewById(R.id.download_all);
        back = findViewById(R.id.back);
        retry.setOnClickListener(this);
        download.setOnClickListener(this);
        saveAs.setOnClickListener(this);
        downloadAll.setOnClickListener(this);
        back.setOnClickListener(this);

        ThemeEngine.getInstance().registerEvent(dependencyLayout, () -> dependencyLayout.setBackgroundTintList(new ColorStateList(new int[][]{{}}, new int[]{ThemeEngine.getInstance().getTheme().getLtColor()})));
    }

    public void setLoading(boolean loading, boolean hasDependency) {
        Schedulers.androidUIThread().execute(() -> {
            progressBar.setVisibility(loading ? View.VISIBLE : View.GONE);
            dependencyLayout.setVisibility(loading || !hasDependency ? View.GONE : View.VISIBLE);
            if (loading) {
                retry.setVisibility(View.GONE);
            }
        });
    }

    public void setFailed() {
        Schedulers.androidUIThread().execute(() -> {
            retry.setVisibility(View.VISIBLE);
            progressBar.setVisibility(View.GONE);
            dependencyLayout.setVisibility(View.GONE);
        });
    }


    @Override
    public void onClick(View view) {
        if (view == retry) {
            com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependencies_retry flowId=" + resourceFlowId);
            loadDependencies(modVersion);
        }
        if (view == download) {
            com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependency_action flowId=" + resourceFlowId + " action=install");
            lastPage.download(modVersion);
        }
        if (view == saveAs) {
            com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependency_action flowId=" + resourceFlowId + " action=save_as");
            lastPage.saveAs(modVersion);
        }
        if (view == downloadAll) {
            com.tungsten.fclcore.util.Logging.LOG.info("[RESOURCE_FLOW_DIAG] dependency_action flowId=" + resourceFlowId + " action=download_all");
            // 一键下载：主模组 + 全部必需前置一起入队
            downloadPage.downloadWithDependencies(downloadPage.getContext(), Profiles.getSelectedProfile(), null, modVersion, "mods");
        }
        if (view == back) {
            back.setEnabled(false);
            for (int i = 0; i < 3; i++) {
                UIManager.getInstance().onBackPressed();
            }
        }
    }
}
