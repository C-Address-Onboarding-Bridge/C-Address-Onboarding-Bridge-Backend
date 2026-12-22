package bridge

import (
  "net/http"
  "net/http/httptest"
  "testing"
)

func testServer() *httptest.Server {
  return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    w.Header().Set("Content-Type", "application/json")
    w.Write([]byte(`{"ok":true}`))
  }))
}

func TestQuote(t *testing.T) {
  s := testServer(); defer s.Close()
  if _, err := New(s.URL).Quote("XLM", "USDC", "1"); err != nil { t.Fatal(err) }
}

func TestStatus(t *testing.T) {
  s := testServer(); defer s.Close()
  if _, err := New(s.URL).Status("id"); err != nil { t.Fatal(err) }
}

func TestPrepareFund(t *testing.T) {
  s := testServer(); defer s.Close()
  if _, err := New(s.URL).PrepareFund(map[string]any{"amount": "1"}); err != nil { t.Fatal(err) }
}
