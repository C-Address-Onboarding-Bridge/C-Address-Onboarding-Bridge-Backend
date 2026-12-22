variable "project_name" {
  description = "Project name used as a prefix for all resource names"
  type        = string
  default     = "c-address-bridge"
}

variable "environment" {
  description = "Deployment environment (e.g. production, staging)"
  type        = string
  default     = "production"
}

variable "aws_region" {
  description = "AWS region for regional resources (us-east-1 required for ACM certs used by CloudFront)"
  type        = string
  default     = "us-east-1"
}

variable "api_origin_domain" {
  description = "Domain name of the API origin (ALB DNS name or ECS service)"
  type        = string
}

variable "cdn_domain_aliases" {
  description = "Custom domain aliases for the CloudFront distribution (e.g. cdn.c-address-bridge.io)"
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "ARN of the ACM certificate for the custom domain aliases (must be in us-east-1)"
  type        = string
  default     = ""

  validation {
    condition = var.acm_certificate_arn == "" || can(
      regex("^arn:aws[a-z-]*:acm:us-east-1:[0-9]{12}:certificate/", var.acm_certificate_arn)
    )
    error_message = "acm_certificate_arn must be empty or an ACM certificate ARN in us-east-1 (CloudFront only accepts certificates from that region)."
  }
}

variable "cloudfront_price_class" {
  description = "CloudFront price class: PriceClass_All | PriceClass_200 | PriceClass_100"
  type        = string
  default     = "PriceClass_100"
}

variable "origin_verify_secret" {
  description = "Secret value added as X-Origin-Verify header to block direct origin access"
  type        = string
  sensitive   = true
}

variable "cdn_log_bucket" {
  description = "S3 bucket name for CloudFront access logs (leave empty to disable logging)"
  type        = string
  default     = ""
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic ARN for CloudWatch alarm notifications (leave empty to disable)"
  type        = string
  default     = ""
}

# ─── WAF (#1244) ──────────────────────────────────────────────────────────────

variable "waf_enabled" {
  description = "Create the WAFv2 web ACL and attach it to the distribution"
  type        = bool
  default     = true
}

variable "waf_mode" {
  description = "\"count\" only records matches (rollout); \"block\" enforces the rules. Set per environment."
  type        = string
  default     = "count"

  validation {
    condition     = contains(["count", "block"], var.waf_mode)
    error_message = "waf_mode must be \"count\" or \"block\"."
  }
}

variable "waf_rate_limit" {
  description = "Requests per IP per 5 minutes before the rate rule matches"
  type        = number
  default     = 2000

  validation {
    condition     = var.waf_rate_limit >= 100
    error_message = "waf_rate_limit must be at least 100 (the AWS minimum)."
  }
}

variable "waf_log_retention_days" {
  description = "CloudWatch retention for WAF logs"
  type        = number
  default     = 30
}
