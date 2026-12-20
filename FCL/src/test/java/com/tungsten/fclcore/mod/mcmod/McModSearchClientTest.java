package com.tungsten.fclcore.mod.mcmod;

import org.junit.Test;

import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class McModSearchClientTest {
    @Test
    public void parsesOnlyValidMcModProjectResults() {
        String html = """
                <div class="search-result-list">
                  <div class="result-item">
                    <div class="head">[IC2] 工业时代2 (Industrial Craft 2)</div>
                    <div class="body">工业时代经典科技模组</div>
                    <span class="info"><a href="//www.mcmod.cn/class/2.html">项目</a>
                      <span class="value">作者</span><span class="value">2026-12-01</span>
                    </span>
                  </div>
                  <div class="result-item">
                    <div class="head">外站结果</div>
                    <span class="info"><a href="https://example.com/class/3.html">外站</a></span>
                  </div>
                </div>
                """;

        List<McModSearchClient.Result> results = McModSearchClient.parseResults(html);

        assertEquals(1, results.size());
        assertEquals("https://www.mcmod.cn/class/2.html", results.get(0).pageUrl());
        assertEquals("[IC2] 工业时代2 (Industrial Craft 2)", results.get(0).title());
        assertEquals("工业时代经典科技模组", results.get(0).description());
        assertEquals("2026-12-01", results.get(0).snapshotTime());
    }

    @Test
    public void rejectsNonProjectAndExternalUrls() {
        assertNull(McModSearchClient.normalizeProjectUrl("https://example.com/class/2.html"));
        assertNull(McModSearchClient.normalizeProjectUrl("https://www.mcmod.cn/user/2.html"));
        assertEquals("https://www.mcmod.cn/modpack/12.html",
                McModSearchClient.normalizeProjectUrl("/modpack/12.html"));
    }

    @Test
    public void encyclopediaEntriesNeverInventDownloadableVersions() {
        McModSearchClient.Result result = new McModSearchClient.Result(
                "https://www.mcmod.cn/class/2.html", "工业时代2", "描述", "2026-12-01");

        assertEquals("https://www.mcmod.cn/class/2.html", result.toRemoteMod().getPageUrl());
        assertEquals(0, result.loadVersions(null).count());
    }

    @Test
    public void discoversOnlyExplicitModrinthModLinksFromMcModPage() {
        String html = """
                <html><body>
                  <a href="https://modrinth.com/mod/sodium">Modrinth</a>
                  <a href="https://github.com/CaffeineMC/sodium">GitHub</a>
                  <a href="https://evil.example/mod/not-sodium">External</a>
                  <a href="https://modrinth.com/shader/sodium-shader">Not a mod</a>
                </body></html>
                """;

        assertEquals("sodium", McModSearchClient.findLinkedModrinthProjectId(html));
        assertNull(McModSearchClient.findLinkedModrinthProjectId(
                "<a href=\"https://evil.example/mod/fake-project\">fake</a>"));
        assertNull(McModSearchClient.findLinkedModrinthProjectId(
                "<a href=\"https://modrinth.com/shader/sodium-shader\">shader</a>"));
    }

    @Test
    public void discoversOnlyExplicitCurseForgeModLinksFromMcModPage() {
        String html = """
                <html><body>
                  <a href="https://www.curseforge.com/minecraft/mc-mods/creepereasybuilding">CurseForge</a>
                  <a href="https://curseforge.com/minecraft/modpacks/example-pack">Not a mod</a>
                  <a href="https://evil.example/minecraft/mc-mods/fake">External</a>
                </body></html>
                """;

        assertEquals("creepereasybuilding", McModSearchClient.findLinkedCurseForgeProjectSlug(html));
        assertNull(McModSearchClient.findLinkedCurseForgeProjectSlug(
                "<a href=\"https://evil.example/minecraft/mc-mods/fake\">fake</a>"));
        assertNull(McModSearchClient.findLinkedCurseForgeProjectSlug(
                "<a href=\"https://curseforge.com/minecraft/modpacks/example-pack\">pack</a>"));
    }

    @Test
    public void emptySearchPageReturnsNoResults() {
        assertEquals(0, McModSearchClient.parseResults("<html><body>blocked</body></html>").size());
    }
}
