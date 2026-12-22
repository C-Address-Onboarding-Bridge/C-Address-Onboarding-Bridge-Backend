# CDN settings for dev. WAF stays in count mode: dev traffic is too low to
# tell false positives from real ones.
environment            = "dev"
waf_enabled            = true
waf_mode               = "count"
waf_rate_limit         = 1000
waf_log_retention_days = 7
