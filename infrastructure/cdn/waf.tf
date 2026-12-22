##############################################################################
# WAFv2 web ACL for the CloudFront distribution (#1244)
#
# Managed rule groups (common exploits, known bad inputs, IP reputation, SQLi)
# plus a per-IP rate limit. Rollout starts in COUNT mode: every rule only
# counts matches, nothing is blocked, while the logs show what would be.
# Switch waf_mode to "block" per environment once false positives are
# ruled out. Plan: docs/security/waf-rollout.md.
#
# CLOUDFRONT-scope ACLs and their log groups must be created in us-east-1,
# which is this module's default region.
##############################################################################

locals {
  waf_name     = "${var.project_name}-cdn-${var.environment}"
  waf_counting = var.waf_mode == "count"

  waf_managed_rule_groups = [
    { name = "AWSManagedRulesAmazonIpReputationList", priority = 10 },
    { name = "AWSManagedRulesCommonRuleSet", priority = 20 },
    { name = "AWSManagedRulesKnownBadInputsRuleSet", priority = 30 },
    { name = "AWSManagedRulesSQLiRuleSet", priority = 40 },
  ]
}

resource "aws_wafv2_web_acl" "cdn" {
  count = var.waf_enabled ? 1 : 0

  name        = local.waf_name
  description = "Managed rules and rate limiting for the C-Address Bridge CDN, ${var.waf_mode} mode"
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  # Per-IP rate limit over a 5-minute window.
  rule {
    name     = "rate-limit-per-ip"
    priority = 1

    action {
      dynamic "count" {
        for_each = local.waf_counting ? [1] : []
        content {}
      }
      dynamic "block" {
        for_each = local.waf_counting ? [] : [1]
        content {}
      }
    }

    statement {
      rate_based_statement {
        limit              = var.waf_rate_limit
        aggregate_key_type = "IP"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.waf_name}-rate-limit"
      sampled_requests_enabled   = true
    }
  }

  dynamic "rule" {
    for_each = local.waf_managed_rule_groups
    content {
      name     = rule.value.name
      priority = rule.value.priority

      # count {} overrides every rule action in the group to COUNT;
      # none {} keeps the group's own actions (block).
      override_action {
        dynamic "count" {
          for_each = local.waf_counting ? [1] : []
          content {}
        }
        dynamic "none" {
          for_each = local.waf_counting ? [] : [1]
          content {}
        }
      }

      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.value.name
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "${local.waf_name}-${rule.value.name}"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = local.waf_name
    sampled_requests_enabled   = true
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
    WafMode     = var.waf_mode
  }
}

# WAF requires log group names to start with "aws-waf-logs-".
resource "aws_cloudwatch_log_group" "waf" {
  count = var.waf_enabled ? 1 : 0

  name              = "aws-waf-logs-${local.waf_name}"
  retention_in_days = var.waf_log_retention_days

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_wafv2_web_acl_logging_configuration" "cdn" {
  count = var.waf_enabled ? 1 : 0

  resource_arn            = aws_wafv2_web_acl.cdn[0].arn
  log_destination_configs = [aws_cloudwatch_log_group.waf[0].arn]

  # Never log credentials.
  redacted_fields {
    single_header {
      name = "authorization"
    }
  }
  redacted_fields {
    single_header {
      name = "x-api-key"
    }
  }
}

output "waf_web_acl_arn" {
  description = "ARN of the CDN web ACL, or null when the WAF is disabled"
  value       = var.waf_enabled ? aws_wafv2_web_acl.cdn[0].arn : null
}
