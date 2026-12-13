package com.tungsten.fclcore.util;

import org.junit.Test;

import java.util.Arrays;

import static org.junit.Assert.assertEquals;

/** Tests tokenization of JVM and game command-line arguments. */
public class StringUtilsTest {

    @Test
    public void tokenizesArgumentsSeparatedByLfAndCrlf() {
        String input = "\n-XX:+UseG1GC\r\n"
                + "-XX:MaxGCPauseMillis=100\r\n"
                + "-XX:+ParallelRefProcEnabled\n"
                + "-XX:+DisableExplicitGC\r\n"
                + "-Xms512m\n"
                + "-Xmx3072m\n";

        assertEquals(Arrays.asList(
                "-XX:+UseG1GC",
                "-XX:MaxGCPauseMillis=100",
                "-XX:+ParallelRefProcEnabled",
                "-XX:+DisableExplicitGC",
                "-Xms512m",
                "-Xmx3072m"
        ), StringUtils.tokenize(input));
    }

    @Test
    public void tokenizesArgumentsSeparatedByTabs() {
        assertEquals(
                Arrays.asList("-XX:+UseG1GC", "-Xmx3072m"),
                StringUtils.tokenize("\t-XX:+UseG1GC\t-Xmx3072m\t")
        );
    }

    @Test
    public void preservesWhitespaceInsideQuotedValues() {
        assertEquals(
                Arrays.asList("-Dexample.value=hello world", "-Xmx3072m"),
                StringUtils.tokenize("-Dexample.value=\"hello world\"\n-Xmx3072m")
        );
    }
}
