package com.tungsten.fclcore.mod;

import org.junit.Test;

import java.util.Arrays;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;

public class ResourceFlowDiagnosticsTest {

    @Test
    public void associatesObjectsWithoutCallingApplicationHashCodeOrEquals() {
        Object first = new Object() {
            @Override
            public int hashCode() {
                throw new AssertionError("diagnostics must not call application hashCode");
            }

            @Override
            public boolean equals(Object other) {
                throw new AssertionError("diagnostics must not call application equals");
            }
        };
        Object second = new Object() {
            @Override
            public int hashCode() {
                throw new AssertionError("diagnostics must not call application hashCode");
            }

            @Override
            public boolean equals(Object other) {
                throw new AssertionError("diagnostics must not call application equals");
            }
        };

        long firstFlow = ResourceFlowDiagnostics.nextFlowId();
        long secondFlow = ResourceFlowDiagnostics.nextFlowId();
        ResourceFlowDiagnostics.associate(first, firstFlow);
        ResourceFlowDiagnostics.associate(second, secondFlow);

        assertEquals(firstFlow, ResourceFlowDiagnostics.flowIdFor(first));
        assertEquals(secondFlow, ResourceFlowDiagnostics.flowIdFor(second));
    }

    @Test
    public void brokenDependencySupportsHashingAndEqualityWithNullFields() {
        RemoteMod.Dependency broken = RemoteMod.Dependency.ofBroken();

        assertEquals(broken, RemoteMod.Dependency.ofBroken());
        assertEquals(broken.hashCode(), RemoteMod.Dependency.ofBroken().hashCode());
    }

    @Test
    public void associateAllKeepsOriginalListAndHandlesNullEntries() {
        Object value = new Object();
        List<Object> values = Arrays.asList(value, null);
        long flowId = ResourceFlowDiagnostics.nextFlowId();

        List<Object> associated = ResourceFlowDiagnostics.associateAll(values, flowId);

        assertSame(values, associated);
        assertEquals(flowId, ResourceFlowDiagnostics.flowIdFor(value));
    }
}
