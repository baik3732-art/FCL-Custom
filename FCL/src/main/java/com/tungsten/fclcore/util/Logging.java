/*
 * Hello Minecraft! Launcher
 * Copyright (C) 2020  huangyuhui <huanghongxun2008@126.com> and contributors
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
package com.tungsten.fclcore.util;

import com.tungsten.fclcore.util.io.IOUtils;

import java.io.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.Arrays;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.logging.*;

public final class Logging {
    private Logging() {
    }

    public static final Logger LOG = Logger.getLogger("FCL");
    private static final ByteArrayOutputStream storedLogs = new ByteArrayOutputStream(IOUtils.DEFAULT_BUFFER_SIZE);

    private static volatile String[] accessTokens = new String[0];
    private static final Pattern AUTHORIZATION_PATTERN = Pattern.compile(
            "(?i)(authorization\\s*[:=]\\s*)(?:bearer\\s+)?([^\\s,;&\\\"']+)");
    private static final Pattern SECRET_ASSIGNMENT_PATTERN = Pattern.compile(
            "(?i)([\\\"']?(?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)[\\\"']?\\s*[:=]\\s*[\\\"']?)([^\\s,;&\\\"']+)");
    private static final Pattern SECRET_QUERY_PATTERN = Pattern.compile(
            "(?i)([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|signature|sig|x-amz-credential|x-amz-security-token|x-amz-signature)=)[^&\\s#]+");
    private static final Pattern SEARCH_QUERY_PATTERN = Pattern.compile(
            "(?i)([?&]searchFilter=)[^&\\s#]+");

    public static synchronized void registerAccessToken(String token) {
        if (token == null || token.isBlank() || Arrays.asList(accessTokens).contains(token)) {
            return;
        }
        final String[] oldAccessTokens = accessTokens;
        final String[] newAccessTokens = Arrays.copyOf(oldAccessTokens, oldAccessTokens.length + 1);

        newAccessTokens[oldAccessTokens.length] = token;

        accessTokens = newAccessTokens;
    }

    public static String filterForbiddenToken(String message) {
        if (message == null) return "";
        for (String token : accessTokens) {
            if (token != null && !token.isBlank()) {
                message = message.replace(token, "<redacted-token>");
            }
        }
        // Defense in depth for accidental logging of request headers, config assignments,
        // or signed URLs. This does not replace the rule to never log secret values.
        Matcher authorizationMatcher = AUTHORIZATION_PATTERN.matcher(message);
        message = authorizationMatcher.replaceAll("$1<redacted>");
        Matcher assignmentMatcher = SECRET_ASSIGNMENT_PATTERN.matcher(message);
        message = assignmentMatcher.replaceAll("$1<redacted>");
        Matcher queryMatcher = SECRET_QUERY_PATTERN.matcher(message);
        message = queryMatcher.replaceAll("$1<redacted>");
        Matcher searchMatcher = SEARCH_QUERY_PATTERN.matcher(message);
        message = searchMatcher.replaceAll("$1<redacted>");
        return message;
    }

    public static void start(Path logFolder) {
        LOG.setLevel(Level.ALL);
        LOG.setUseParentHandlers(false);
        LOG.setFilter(record -> {
            record.setMessage(format(record));
            return true;
        });

        DefaultFormatter formatter = new DefaultFormatter();
        try {
            if (Files.isRegularFile(logFolder))
                Files.delete(logFolder);

            Files.createDirectories(logFolder);
            // Keep recent logs across process restarts and rotate at a bounded size so a crash
            // does not erase the previous session before the user can export diagnostics.
            FileHandler fileHandler = new FileHandler(
                    logFolder.resolve("fcl.log").toAbsolutePath().toString(),
                    5 * 1024 * 1024, 3, true);
            fileHandler.setLevel(Level.FINEST);
            fileHandler.setFormatter(formatter);
            fileHandler.setEncoding("UTF-8");
            LOG.addHandler(fileHandler);
        } catch (IOException e) {
            System.err.println("Unable to create fcl.log\n" + StringUtils.getStackTrace(e));
        }

        ConsoleHandler consoleHandler = new ConsoleHandler();
        consoleHandler.setFormatter(formatter);
        consoleHandler.setLevel(Level.FINER);
        LOG.addHandler(consoleHandler);

        StreamHandler streamHandler = new StreamHandler(storedLogs, formatter) {
            @Override
            public synchronized void publish(LogRecord record) {
                super.publish(record);
                flush();
            }
        };
        try {
            streamHandler.setEncoding("UTF-8");
        } catch (UnsupportedEncodingException e) {
            e.printStackTrace();
        }
        streamHandler.setLevel(Level.ALL);
        LOG.addHandler(streamHandler);
    }

    public static void initForTest() {
        LOG.setLevel(Level.ALL);
        LOG.setUseParentHandlers(false);

        ConsoleHandler consoleHandler = new ConsoleHandler();
        consoleHandler.setFormatter(new DefaultFormatter());
        consoleHandler.setLevel(Level.FINER);
        LOG.addHandler(consoleHandler);
    }

    /** Flush all configured handlers before the diagnostic exporter reads persisted log files. */
    public static void flush() {
        for (Handler handler : LOG.getHandlers()) {
            try {
                handler.flush();
            } catch (RuntimeException ignored) {
                // A failing optional handler must not prevent export from the remaining handlers.
            }
        }
    }

    public static byte[] getRawLogs() {
        return storedLogs.toByteArray();
    }

    public static String getLogs() {
        try {
            return storedLogs.toString("UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new InternalError(e);
        }
    }

    private static final DateTimeFormatter TIME_FORMATTER = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault());

    private static String format(LogRecord record) {
        String message = filterForbiddenToken(record.getMessage());

        StringBuilder builder = new StringBuilder(128 + message.length());
        builder.append('[');
        TIME_FORMATTER.formatTo(Instant.ofEpochMilli(record.getMillis()), builder);
        builder.append(']');

        builder.append(" [")
                .append(record.getSourceClassName())
                .append('.')
                .append(record.getSourceMethodName())
                .append('/')
                .append(record.getLevel().getName())
                .append("] ")
                .append(message)
                .append('\n');


        Throwable thrown = record.getThrown();
        if (thrown == null) {
            return filterForbiddenToken(builder.toString());
        } else {
            StringWriter writer = new StringWriter(builder.length() + 2048);
            writer.getBuffer().append(builder);
            try (PrintWriter printWriter = new PrintWriter(writer)) {
                thrown.printStackTrace(printWriter);
            }

            // Exception messages can include request URLs or header fragments.
            // Sanitize the complete stack trace, not only the one-line log message.
            return filterForbiddenToken(writer.toString());
        }
    }

    private static final class DefaultFormatter extends Formatter {
        @Override
        public String format(LogRecord record) {
            return record.getMessage();
        }
    }
}
