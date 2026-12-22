// Package bridge provides a versioned Go client for the C-Address Bridge API (#1217).
package bridge

import (
  "bytes"
  "encoding/json"
  "fmt"
  "net/http"
)

type Client struct {
  BaseURL string
  HTTP    *http.Client
}

func New(baseURL string) *Client { return &Client{BaseURL: baseURL, HTTP: http.DefaultClient} }

func (c *Client) get(path string, out any) error {
  resp, err := c.HTTP.Get(c.BaseURL + path)
  if err != nil { return err }
  defer resp.Body.Close()
  if resp.StatusCode != http.StatusOK { return fmt.Errorf("status %d", resp.StatusCode) }
  return json.NewDecoder(resp.Body).Decode(out)
}

func (c *Client) Quote(from, to, amount string) (map[string]any, error) {
  var out map[string]any
  err := c.get(fmt.Sprintf("/api/v1/quote?from=%s&to=%s&amount=%s", from, to, amount), &out)
  return out, err
}

func (c *Client) Status(id string) (map[string]any, error) {
  var out map[string]any
  err := c.get("/api/v1/status/"+id, &out)
  return out, err
}

func (c *Client) PrepareFund(body map[string]any) (map[string]any, error) {
  data, err := json.Marshal(body)
  if err != nil { return nil, err }
  resp, err := c.HTTP.Post(c.BaseURL+"/api/v1/fund/prepare", "application/json", bytes.NewReader(data))
  if err != nil { return nil, err }
  defer resp.Body.Close()
  var out map[string]any
  if err := json.NewDecoder(resp.Body).Decode(&out); err != nil { return nil, err }
  return out, nil
}
