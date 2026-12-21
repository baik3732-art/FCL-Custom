package com.tungsten.fclcore.util;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class LoggingRedactionTest {
    @Test
    public void redactsApiKeysAuthorizationAndCredentialAssignments() {
        String message = "X-API-KEY: curse-secret Authorization: Bearer oauth-secret password=hunter2";
        String filtered = Logging.filterForbiddenToken(message);

        assertFalse(filtered.contains("curse-secret"));
        assertFalse(filtered.contains("oauth-secret"));
        assertFalse(filtered.contains("hunter2"));
        assertTrue(filtered.contains("<redacted>"));
    }

    @Test
    public void redactsSecretsInQueryParameters() {
        String message = "GET https://example.test/resource?access_token=private-token&keep=1";
        String filtered = Logging.filterForbiddenToken(message);

        assertFalse(filtered.contains("private-token"));
        assertTrue(filtered.contains("keep=1"));
    }

    @Test
    public void redactsFreeTextSearchFromExceptionUrls() {
        String filtered = Logging.filterForbiddenToken(
                "ResponseCodeException: https://api.curseforge.com/v1/mods/search?searchFilter=private+world&classId=17");
        assertFalse(filtered.contains("private+world"));
        assertTrue(filtered.contains("classId=17"));
    }

    @Test
    public void redactsRegisteredAccessTokens() {
        String token = "registered-private-token";
        Logging.registerAccessToken(token);

        String filtered = Logging.filterForbiddenToken("token=" + token);

        assertFalse(filtered.contains(token));
        assertTrue(filtered.contains("<redacted-token>") || filtered.contains("<redacted>"));
    }
}
