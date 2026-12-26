package com.tungsten.fcl.ui.account;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Uses the configured model only to translate a natural-language resource request
 * into safe search filters. Resource discovery and all downloads remain in FCL.
 */
public final class ApiSearchAssistant {
    private ApiSearchAssistant() {
    }

    public static SearchIntent interpret(Context context, String userRequest, String resourceType) throws Exception {
        String apiKey = ApiKeyStore.getApiKey(context);
        String model = ApiKeyStore.getDefaultModel(context);
        if (apiKey == null || apiKey.trim().isEmpty()) {
            throw new IllegalStateException("请先在账号页配置熙数 API Key");
        }
        if (model == null || model.trim().isEmpty()) {
            throw new IllegalStateException("尚未获取可用模型，请先重新连接熙数 API");
        }

        HttpURLConnection connection = (HttpURLConnection) new URL(ApiKeyStore.BASE_URL + "/chat/completions").openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(35000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Authorization", "Bearer " + apiKey);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        connection.setRequestProperty("Accept", "application/json");

        JSONObject system = new JSONObject();
        system.put("role", "system");
        system.put("content",
                "你是 Minecraft Java 版资源搜索条件解析器，不是聊天助手。"
                + "只把用户需求转换成搜索参数，不要搜索网页，不要编造项目、文件、ID、下载地址。"
                + "必须只输出一个 JSON 对象，字段为 query、game_version、loader。"
                + "query 是适合资源平台搜索框的简洁关键词，保留项目专名，去掉自然语言冗余。"
                + "game_version 是明确提到的 Minecraft 版本；未提到则为空字符串。"
                + "loader 只能是 forge、neoforge、fabric、quilt、any；未提到则为 any。"
                + "如果用户没有明确版本或加载器，不要猜测。");
        JSONObject user = new JSONObject();
        user.put("role", "user");
        user.put("content", "当前资源类型：" + resourceType + "\n用户需求：" + userRequest);

        JSONArray messages = new JSONArray().put(system).put(user);
        JSONObject payload = new JSONObject();
        payload.put("model", model);
        payload.put("messages", messages);
        payload.put("temperature", 0.1);

        try {
            byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 200 && status < 300
                    ? connection.getInputStream() : connection.getErrorStream();
            StringBuilder response = new StringBuilder();
            if (stream != null) {
                try (InputStream input = stream;
                     BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        response.append(line);
                        if (response.length() > 1024 * 1024) {
                            throw new IllegalStateException("API 响应过大");
                        }
                    }
                }
            }
            if (status < 200 || status >= 300) {
                throw new IllegalStateException("熙数 API 请求失败，HTTP " + status);
            }
            JSONObject envelope = new JSONObject(response.toString());
            JSONArray choices = envelope.optJSONArray("choices");
            if (choices == null || choices.length() == 0) {
                throw new IllegalStateException("模型没有返回搜索条件");
            }
            JSONObject message = choices.getJSONObject(0).optJSONObject("message");
            String content = message == null ? "" : message.optString("content", "").trim();
            if (content.startsWith("```")) {
                content = content.replaceFirst("^\\```(?:json)?\\s*", "");
                content = content.replaceFirst("\\s*\\```$", "");
            }
            JSONObject parsed = new JSONObject(content);
            String query = parsed.optString("query", "").trim();
            String gameVersion = parsed.optString("game_version", "").trim();
            String loader = parsed.optString("loader", "any").trim().toLowerCase();
            if (query.isEmpty()) {
                throw new IllegalStateException("模型没有生成有效搜索关键词");
            }
            if (!loader.equals("forge") && !loader.equals("neoforge")
                    && !loader.equals("fabric") && !loader.equals("quilt")) {
                loader = "any";
            }
            return new SearchIntent(query, gameVersion, loader);
        } finally {
            connection.disconnect();
        }
    }

    public static final class SearchIntent {
        private final String query;
        private final String gameVersion;
        private final String loader;

        SearchIntent(String query, String gameVersion, String loader) {
            this.query = query;
            this.gameVersion = gameVersion;
            this.loader = loader;
        }

        public String getQuery() { return query; }
        public String getGameVersion() { return gameVersion; }
        public String getLoader() { return loader; }
    }
}
