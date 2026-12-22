##############################################################################
# Application Load Balancer for the API (#1242)
#
# HTTPS listener with an ACM certificate, HTTP → HTTPS redirect, a target
# group with a configurable health check (default /health), and access logs
# to a dedicated S3 bucket. Off by default (alb_enabled = false) so existing
# plans need no new variables; enable per environment once vpc_id, subnets
# and the certificate exist. See docs/load-balancer.md.
##############################################################################

locals {
  alb_name = "c-address-api-${var.environment}"
}

# ─── Access logs bucket ──────────────────────────────────────────────────────

resource "aws_s3_bucket" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  bucket        = "c-address-alb-logs-${var.environment}"
  force_destroy = var.environment != "production"
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  bucket                  = aws_s3_bucket.alb_logs[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  rule {
    # ALB log delivery supports only SSE-S3 (AES256), not KMS.
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  rule {
    id     = "expire-access-logs"
    status = "Enabled"
    filter {}
    expiration {
      days = var.alb_log_retention_days
    }
  }
}

data "aws_elb_service_account" "main" {}

data "aws_iam_policy_document" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  statement {
    sid       = "AllowELBLogDelivery"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.alb_logs[0].arn}/alb/AWSLogs/*"]
    principals {
      type        = "AWS"
      identifiers = [data.aws_elb_service_account.main.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "alb_logs" {
  count = var.alb_enabled ? 1 : 0

  bucket = aws_s3_bucket.alb_logs[0].id
  policy = data.aws_iam_policy_document.alb_logs[0].json
}

# ─── Security group ──────────────────────────────────────────────────────────

resource "aws_security_group" "alb" {
  count = var.alb_enabled ? 1 : 0

  name        = "${local.alb_name}-alb"
  description = "Public HTTP/HTTPS to the API load balancer"
  vpc_id      = var.vpc_id
}

# Public entry point by design: the API serves internet clients (CloudFront
# and SDK users). Narrow alb_ingress_cidrs to CloudFront ranges if desired.
#trivy:ignore:AVD-AWS-0107
resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  for_each = var.alb_enabled ? toset(var.alb_ingress_cidrs) : toset([])

  security_group_id = aws_security_group.alb[0].id
  description       = "HTTPS from ${each.value}"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

# Port 80 only redirects to 443.
#trivy:ignore:AVD-AWS-0107
resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  for_each = var.alb_enabled ? toset(var.alb_ingress_cidrs) : toset([])

  security_group_id = aws_security_group.alb[0].id
  description       = "HTTP from ${each.value} (redirected to HTTPS)"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = each.value
}

resource "aws_vpc_security_group_egress_rule" "alb_to_targets" {
  count = var.alb_enabled ? 1 : 0

  security_group_id = aws_security_group.alb[0].id
  description       = "To API targets inside the VPC"
  ip_protocol       = "tcp"
  from_port         = var.api_container_port
  to_port           = var.api_container_port
  cidr_ipv4         = var.vpc_cidr
}

# ─── Load balancer, target group, listeners ──────────────────────────────────

# Internet-facing on purpose: it is the API's public entry point.
#trivy:ignore:AVD-AWS-0053
resource "aws_lb" "api" {
  count = var.alb_enabled ? 1 : 0

  name                       = local.alb_name
  load_balancer_type         = "application"
  internal                   = false
  security_groups            = [aws_security_group.alb[0].id]
  subnets                    = var.public_subnet_ids
  drop_invalid_header_fields = true
  idle_timeout               = 60
  enable_deletion_protection = var.environment == "production"

  access_logs {
    bucket  = aws_s3_bucket.alb_logs[0].id
    prefix  = "alb"
    enabled = true
  }

  depends_on = [aws_s3_bucket_policy.alb_logs]
}

resource "aws_lb_target_group" "api" {
  count = var.alb_enabled ? 1 : 0

  name                 = "${local.alb_name}-tg"
  port                 = var.api_container_port
  protocol             = "HTTP"
  target_type          = "ip" # ECS awsvpc tasks
  vpc_id               = var.vpc_id
  deregistration_delay = 30 # matches the API's graceful shutdown window

  health_check {
    enabled             = true
    path                = var.alb_health_check_path
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http_redirect" {
  count = var.alb_enabled ? 1 : 0

  load_balancer_arn = aws_lb.api[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  count = var.alb_enabled ? 1 : 0

  load_balancer_arn = aws_lb.api[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.alb_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api[0].arn
  }
}

output "alb_dns_name" {
  description = "DNS name of the API load balancer (CNAME/alias target), or null when disabled"
  value       = var.alb_enabled ? aws_lb.api[0].dns_name : null
}

output "alb_target_group_arn" {
  description = "Target group to register the API ECS service with, or null when disabled"
  value       = var.alb_enabled ? aws_lb_target_group.api[0].arn : null
}
