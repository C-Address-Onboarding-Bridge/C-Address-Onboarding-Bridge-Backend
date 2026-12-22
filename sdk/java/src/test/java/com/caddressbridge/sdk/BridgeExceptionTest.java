package com.caddressbridge.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

class BridgeExceptionTest {

    @Test
    void extractsMessageFromJsonBody() {
        BridgeException ex = BridgeException.fromResponse(401, "{\"error\": \"invalid_api_key\"}");
        assertEquals(401, ex.getStatusCode());
        assertEquals("invalid_api_key", ex.getMessage());
    }

    @Test
    void extractsMessageWhenOtherFieldsPrecedeIt() {
        BridgeException ex = BridgeException.fromResponse(400, "{\"error\": \"validation_error\", \"details\": []}");
        assertEquals(400, ex.getStatusCode());
        assertEquals("validation_error", ex.getMessage());
    }

    @Test
    void fallsBackToRawBodyWhenNoMessageField() {
        BridgeException ex = BridgeException.fromResponse(502, "<html>Bad Gateway</html>");
        assertEquals(502, ex.getStatusCode());
        assertEquals("<html>Bad Gateway</html>", ex.getMessage());
    }

    @Test
    void handlesNullAndEmptyBodies() {
        assertNull(BridgeException.fromResponse(404, null).getMessage());
        assertEquals("", BridgeException.fromResponse(404, "").getMessage());
    }
}
