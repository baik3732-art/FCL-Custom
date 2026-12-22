package com.tungsten.fcl.ui.download.common;

import static com.tungsten.fclcore.util.Logging.LOG;

import android.content.Context;
import android.widget.ListView;

import com.mio.download.DownloadManager;

import com.tungsten.fcl.R;
import com.tungsten.fcl.activity.MainActivity;
import com.tungsten.fcl.ui.UIManager;
import com.tungsten.fcl.ui.download.DownloadUI;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.ResourceFlowDiagnostics;
import com.tungsten.fclcore.task.FileDownloadTask;
import com.tungsten.fclcore.task.Task;
import com.tungsten.fclcore.task.TaskExecutor;
import com.tungsten.fclcore.task.TaskListener;
import com.tungsten.fclcore.util.io.NetworkUtils;
import com.tungsten.fcllibrary.component.ui.FCLPage;

import org.jetbrains.annotations.Nullable;

import java.io.File;
import java.util.List;

public class RemoteModVersionPage extends FCLPage {

    private final RemoteModVersionPage.DownloadCallback callback;
    private final int pinnedPageId;
    private final long resourceFlowId;

    /**
     * @param pinnedPageId 本页内容所属的下载模式（上游详情页创建时固定）。
     *                     不能用 {@code downloadPage.getPageId()} 现取：共享页模式可能在别处被切换，
     *                     而本页回调（安装目录）固定，现取会让两者不一致——
     *                     例如光影模式下现取到 MOD 而回调仍是光影，下载落错目录。
     */
    public RemoteModVersionPage(Context context, int id, List<RemoteMod.Version> list, @Nullable RemoteModVersionPage.DownloadCallback callback, DownloadPage downloadPage, int pinnedPageId) {
        super(context, id, R.layout.page_download_addon_version);
        this.callback = callback;
        this.pinnedPageId = pinnedPageId;
        this.resourceFlowId = list == null || list.isEmpty() ? ResourceFlowDiagnostics.currentOrNewFlowId() : ResourceFlowDiagnostics.flowIdFor(list.get(0));
        LOG.info("[RESOURCE_FLOW_DIAG] version_page_open flowId=" + resourceFlowId + " pageMode=" + pinnedPageId + " projectId=" + (list == null || list.isEmpty() ? "<empty>" : list.get(0).modid()) + " versionCount=" + (list == null ? -1 : list.size()));
        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
            LOG.info("[WORLD_DIAG] version_page_open projectId="
                    + (list == null || list.isEmpty() ? "<unknown>" : list.get(0).modid())
                    + " versionCount=" + (list == null ? -1 : list.size())
                    + " downloadCallbackPresent=" + (callback != null));
        }

        // 原 onStart 逻辑：页面构造即初始化列表
        ListView listView = findViewById(R.id.list);
        ModVersionAdapter adapter = new ModVersionAdapter(getContext(), list, modVersion -> {
            // 模组模式先出下载选项页（可加前置），其余模式直接下载；判定与回调同源
            LOG.info("[RESOURCE_FLOW_DIAG] version_selected flowId=" + resourceFlowId + " projectId=" + modVersion.modid() + " version=" + modVersion.name() + " filePresent=" + (modVersion.file() != null) + " urlPresent=" + (modVersion.file() != null && modVersion.file().url() != null && !modVersion.file().url().isBlank()));
            if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_MOD) {
                RemoteModDownloadPage page = new RemoteModDownloadPage(getContext(), FCLPage.PAGE_ID_TEMP, modVersion, callback, this, downloadPage);
                UIManager.getInstance().getDownloadUI().showTempPage(page);
            } else {
                download(modVersion);
            }
        });
        listView.setAdapter(adapter);
    }

    public void download(RemoteMod.Version file) {
        LOG.info("[RESOURCE_FLOW_DIAG] download_selected flowId=" + resourceFlowId + " projectId=" + file.modid() + " filenamePresent=" + (file.file() != null && file.file().filename() != null && !file.file().filename().isBlank()) + " urlPresent=" + (file.file() != null && file.file().url() != null && !file.file().url().isBlank()) + " saveAs=" + (callback == null));
        if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
            LOG.info("[WORLD_DIAG] version_download_selected projectId=" + file.modid()
                    + " filenamePresent=" + (file.file() != null && file.file().filename() != null
                    && !file.file().filename().isBlank())
                    + " downloadUrlPresent=" + (file.file() != null && file.file().url() != null
                    && !file.file().url().isBlank())
                    + " integrityMetadataPresent=" + (file.file() != null && file.file().getIntegrityCheck() != null)
                    + " action=" + (this.callback == null ? "save_as" : "install_callback"));
        }
        if (this.callback == null) {
            saveAs(file);
        } else {
            this.callback.download(file);
        }
    }

    public void saveAs(RemoteMod.Version file) {
        MainActivity.getInstance().fileLauncher.launchSingleSelection(null, null, true, files -> {
            if (files == null) {
                if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                    LOG.info("[WORLD_DIAG] save_as_cancelled projectId=" + file.modid());
                }
                return;
            }
            String folder = files.get(0).getPath();
            if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                LOG.info("[WORLD_DIAG] save_as_destination_selected projectId=" + file.modid()
                        + " filename=" + file.file().filename());
            }
            FileDownloadTask fileTask = new FileDownloadTask(NetworkUtils.toURL(file.file().url()), new File(folder, file.file().filename()), file.file().getIntegrityCheck());
            fileTask.setName(file.name());
            fileTask.setDiagnosticFlowId(resourceFlowId);
            LOG.info("[RESOURCE_FLOW_DIAG] save_as_submitted flowId=" + resourceFlowId + " projectId=" + file.modid() + " filename=" + file.file().filename() + " checksumPresent=" + (file.file().getIntegrityCheck() != null));
            Task<Void> downloadTask = Task.composeAsync(() -> fileTask);
            TaskExecutor executor = downloadTask.executor();
            DownloadManager.submit(file.file().filename(), fileTask, executor);
            executor.addTaskListener(new TaskListener() {
                @Override
                public void onStop(boolean success, TaskExecutor finishedExecutor) {
                    File target = fileTask.getFile();
                    Exception failure = finishedExecutor.getException();
                    LOG.info("[RESOURCE_FLOW_DIAG] save_as_finished flowId=" + resourceFlowId
                            + " success=" + success + " exists=" + target.isFile()
                            + " bytes=" + (target.isFile() ? target.length() : -1L)
                            + " error=" + ResourceFlowDiagnostics.errorType(failure));
                    if (!success && failure != null) {
                        LOG.log(java.util.logging.Level.WARNING, "[RESOURCE_FLOW_DIAG] save_as_failed flowId="
                                + resourceFlowId + " projectId=" + file.modid(), failure);
                    }
                    if (pinnedPageId == DownloadUI.PAGE_ID_DOWNLOAD_WORLD) {
                        LOG.info("[WORLD_DIAG] save_as_task_finished projectId=" + file.modid()
                                + " success=" + success + " targetExists=" + target.isFile()
                                + " targetLength=" + (target.isFile() ? target.length() : -1L)
                                + " errorType=" + (failure == null ? "none" : failure.getClass().getSimpleName()));
                    }
                }
            });
            executor.start();
        });
    }


    public interface DownloadCallback {
        void download(RemoteMod.Version file);
    }
}
