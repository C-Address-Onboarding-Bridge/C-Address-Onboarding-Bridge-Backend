# Mutual TLS: client certificate → tenant (#1184)

Off by default. When enabled, a client certificate verified by the TLS-terminating
proxy identifies the tenant (an API key), either on its own or as a second
factor next to an API key or OAuth token.

## How it works

1. The proxy terminates TLS, **verifies** the client certificate against your CA,
   and forwards it in a header.
2. The API trusts that header **only if the TCP peer** (`req.socket.remoteAddress`,
   not `X-Forwarded-For`) is in `MTLS_TRUSTED_PROXIES`. From anyone else the
   header is removed and ignored.
3. The certificate's SHA-256 fingerprint is looked up in `MTLS_CERT_BINDINGS`.
   An expired or not-yet-valid certificate is ignored.
4. Authentication:
   - cert only: authenticates as the bound key, with that key's scopes and revocation;
   - cert + API key or token: both must be the same tenant, else `401 client_certificate_mismatch`;
   - unbound cert: no identity; normal authentication applies.

| Variable | Default | |
|---|---|---|
| `MTLS_ENABLED` | `false` | |
| `MTLS_TRUSTED_PROXIES` | (none) | comma-separated IPs/CIDRs of the proxies; **required** when enabled (startup fails without it) |
| `MTLS_CERT_HEADER` | `x-client-cert` | URL-encoded PEM, or a SHA-256 fingerprint |
| `MTLS_CERT_BINDINGS` | `{}` | JSON `{"<sha256 fingerprint>": "<api key id>"}` |

Fingerprint of a certificate:

```bash
openssl x509 -in client.pem -noout -fingerprint -sha256
```

Make sure nothing but the proxy can reach the API's port (security group / network
policy), and that the proxy **overwrites** the header rather than passing a
client-supplied one through.

## AWS Application Load Balancer

Enable mutual TLS on the HTTPS listener in **verify** mode with a trust store
holding your client CA. The ALB forwards the leaf certificate, URL-encoded PEM, in
`X-Amzn-Mtls-Clientcert-Leaf`, and replaces any value the client sent.

```bash
aws elbv2 modify-listener --listener-arn "$LISTENER" \
  --mutual-authentication Mode=verify,TrustStoreArn="$TRUST_STORE_ARN"
```

```bash
MTLS_ENABLED=true
MTLS_CERT_HEADER=x-amzn-mtls-clientcert-leaf
MTLS_TRUSTED_PROXIES=10.0.0.0/16        # the ALB's subnets
MTLS_CERT_BINDINGS={"92d221db…ac68":"key_1734…"}
```

## Nginx

```nginx
server {
  listen 443 ssl;
  ssl_certificate         /etc/nginx/tls/server.pem;
  ssl_certificate_key     /etc/nginx/tls/server.key;
  ssl_client_certificate  /etc/nginx/tls/client-ca.pem;
  ssl_verify_client       optional;   # "on" to require a certificate for every request
  ssl_verify_depth        2;

  location /api/ {
    proxy_pass http://bridge_api;
    # Only forward a certificate nginx verified; always overwrite the client's header.
    set $client_cert "";
    if ($ssl_client_verify = SUCCESS) { set $client_cert $ssl_client_escaped_cert; }
    proxy_set_header X-Client-Cert $client_cert;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

```bash
MTLS_ENABLED=true
MTLS_TRUSTED_PROXIES=10.0.1.10/32       # the nginx host(s)
MTLS_CERT_BINDINGS={"92d221db…ac68":"key_1734…"}
```

Rotating a certificate: add the new fingerprint, deploy, switch the client, remove
the old one. Offboarding a tenant lists any binding to its key as a manual step.
