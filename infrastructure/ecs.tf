##############################################################################
# ECS task definition, services, IAM roles and log configuration (#1240)
#
# Defines:
#   - Execution and task IAM roles with Secrets Manager + ECR + CloudWatch
#     access.
#   - CloudWatch log groups for the API and worker containers.
#   - ECS task definitions (API + worker) with secrets injected from
#     Secrets Manager.
#   - Fargate services for both the API and the worker.
#
# The API service is wired to the ALB target group when alb_enabled = true.
# Autoscaling (autoscaling.tf) activates once api_service_name /
# worker_service_name are set to the resource names below; pass them in as
# variables once the services exist.
##############################################################################

locals {
  api_name    = "c-address-api-${var.environment}"
  worker_name = "c-address-worker-${var.environment}"
}

# ─── Variables ───────────────────────────────────────────────────────────────

variable "ecr_image_api" {
  description = "Full ECR image URI for the API container (e.g. 123456789.dkr.ecr.us-east-1.amazonaws.com/c-address-api:latest)"
  type        = string
}

variable "ecr_image_worker" {
  description = "Full ECR image URI for the worker container"
  type        = string
}

variable "api_cpu" {
  description = "vCPU units for the API task (256 = 0.25 vCPU)"
  type        = number
  default     = 512
}

variable "api_memory" {
  description = "Memory (MiB) for the API task"
  type        = number
  default     = 1024
}

variable "worker_cpu" {
  description = "vCPU units for the worker task"
  type        = number
  default     = 256
}

variable "worker_memory" {
  description = "Memory (MiB) for the worker task"
  type        = number
  default     = 512
}

variable "api_desired_count" {
  description = "Desired running task count for the API service"
  type        = number
  default     = 1
}

variable "worker_desired_count" {
  description = "Desired running task count for the worker service"
  type        = number
  default     = 1
}

variable "log_retention_days" {
  description = "Number of days to retain ECS container logs in CloudWatch"
  type        = number
  default     = 30
}

# ─── CloudWatch log groups ───────────────────────────────────────────────────

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/c-address/${var.environment}/api"
  retention_in_days = var.log_retention_days

  tags = {
    Environment = var.environment
    Service     = "api"
  }
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/ecs/c-address/${var.environment}/worker"
  retention_in_days = var.log_retention_days

  tags = {
    Environment = var.environment
    Service     = "worker"
  }
}

# ─── IAM: execution role (ECS agent — pulls images, reads secrets) ───────────

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_execution" {
  name               = "c-address-ecs-execution-${var.environment}"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json

  tags = {
    Environment = var.environment
  }
}

# AWS-managed policy that covers ECR pull + CloudWatch Logs.
resource "aws_iam_role_policy_attachment" "ecs_execution_managed" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Allow ECS to fetch secrets from Secrets Manager so they are injected as
# environment variables at task startup — no application code change needed.
data "aws_iam_policy_document" "ecs_execution_secrets" {
  statement {
    sid     = "GetApiSecrets"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      aws_secretsmanager_secret.api_secrets.arn,
    ]
  }
}

resource "aws_iam_role_policy" "ecs_execution_secrets" {
  name   = "c-address-ecs-execution-secrets-${var.environment}"
  role   = aws_iam_role.ecs_execution.id
  policy = data.aws_iam_policy_document.ecs_execution_secrets.json
}

# ─── IAM: task role (application code — runtime AWS API calls) ───────────────

resource "aws_iam_role" "ecs_task" {
  name               = "c-address-ecs-task-${var.environment}"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json

  tags = {
    Environment = var.environment
  }
}

# Allow the application to write logs and emit CloudWatch metrics at runtime.
data "aws_iam_policy_document" "ecs_task_permissions" {
  statement {
    sid    = "CloudWatchLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.api.arn}:*",
      "${aws_cloudwatch_log_group.worker.arn}:*",
    ]
  }

  statement {
    sid    = "CloudWatchMetrics"
    effect = "Allow"
    actions = [
      "cloudwatch:PutMetricData",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["CAddress/Bridge"]
    }
  }
}

resource "aws_iam_role_policy" "ecs_task_permissions" {
  name   = "c-address-ecs-task-${var.environment}"
  role   = aws_iam_role.ecs_task.id
  policy = data.aws_iam_policy_document.ecs_task_permissions.json
}

# ─── Task definitions ────────────────────────────────────────────────────────
#
# Secrets from Secrets Manager are injected as individual environment variables
# using the `valueFrom` syntax with a JSON key selector
# (arn:...:secret-name:key::). The secret must be a JSON object whose keys
# match the variable names below. Update the JSON in Secrets Manager via the
# console or `aws secretsmanager put-secret-value` — no Terraform apply needed.

locals {
  secret_arn = aws_secretsmanager_secret.api_secrets.arn

  # Secrets injected from the single Secrets Manager JSON object.
  # Add entries here whenever a new secret key is added to the JSON.
  common_secrets = [
    { name = "DATABASE_URL",          valueFrom = "${local.secret_arn}:DATABASE_URL::" },
    { name = "REDIS_URL",             valueFrom = "${local.secret_arn}:REDIS_URL::" },
    { name = "WEBHOOK_SIGNING_SECRET", valueFrom = "${local.secret_arn}:WEBHOOK_SIGNING_SECRET::" },
    { name = "SIGNING_SECRET",        valueFrom = "${local.secret_arn}:SIGNING_SECRET::" },
    { name = "API_KEYS",              valueFrom = "${local.secret_arn}:API_KEYS::" },
    { name = "ADMIN_API_KEY",         valueFrom = "${local.secret_arn}:ADMIN_API_KEY::" },
    { name = "MOONPAY_API_KEY",       valueFrom = "${local.secret_arn}:MOONPAY_API_KEY::" },
    { name = "MOONPAY_SECRET_KEY",    valueFrom = "${local.secret_arn}:MOONPAY_SECRET_KEY::" },
    { name = "TRANSAK_API_KEY",       valueFrom = "${local.secret_arn}:TRANSAK_API_KEY::" },
    { name = "RAMP_API_SECRET",       valueFrom = "${local.secret_arn}:RAMP_API_SECRET::" },
    { name = "BINANCE_API_KEY",       valueFrom = "${local.secret_arn}:BINANCE_API_KEY::" },
    { name = "BINANCE_API_SECRET",    valueFrom = "${local.secret_arn}:BINANCE_API_SECRET::" },
    { name = "OKX_API_KEY",           valueFrom = "${local.secret_arn}:OKX_API_KEY::" },
    { name = "OKX_API_SECRET",        valueFrom = "${local.secret_arn}:OKX_API_SECRET::" },
    { name = "OKX_API_PASSPHRASE",    valueFrom = "${local.secret_arn}:OKX_API_PASSPHRASE::" },
    { name = "BYBIT_API_KEY",         valueFrom = "${local.secret_arn}:BYBIT_API_KEY::" },
    { name = "BYBIT_API_SECRET",      valueFrom = "${local.secret_arn}:BYBIT_API_SECRET::" },
  ]

  common_env = [
    { name = "NODE_ENV",              value = var.environment == "production" ? "production" : "development" },
    { name = "PORT",                  value = tostring(var.service_port) },
    { name = "HOST",                  value = "0.0.0.0" },
    { name = "LOG_LEVEL",             value = var.environment == "production" ? "info" : "debug" },
    { name = "TRANSAK_ENVIRONMENT",   value = var.environment == "production" ? "PRODUCTION" : "STAGING" },
  ]
}

resource "aws_ecs_task_definition" "api" {
  family                   = "c-address-api-${var.environment}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.api_cpu)
  memory                   = tostring(var.api_memory)
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name      = "api"
      image     = var.ecr_image_api
      essential = true

      portMappings = [
        {
          containerPort = var.service_port
          protocol      = "tcp"
        }
      ]

      environment = local.common_env
      secrets     = local.common_secrets

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.api.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "api"
        }
      }

      healthCheck = {
        command     = ["CMD-SHELL", "wget -qO- http://localhost:${var.service_port}/health || exit 1"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 30
      }
    }
  ])

  tags = {
    Environment = var.environment
    Service     = "api"
  }
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "c-address-worker-${var.environment}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.worker_cpu)
  memory                   = tostring(var.worker_memory)
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name      = "worker"
      image     = var.ecr_image_worker
      essential = true

      environment = concat(local.common_env, [
        { name = "JOBS_ENABLED", value = "true" }
      ])
      secrets = local.common_secrets

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.worker.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "worker"
        }
      }
    }
  ])

  tags = {
    Environment = var.environment
    Service     = "worker"
  }
}

# ─── ECS Services ────────────────────────────────────────────────────────────

resource "aws_ecs_service" "api" {
  name                               = local.api_name
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = var.api_desired_count
  launch_type                        = "FARGATE"
  # Keep old tasks running until replacements pass their health checks.
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.service.id]
    assign_public_ip = false
  }

  dynamic "load_balancer" {
    for_each = var.alb_enabled ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.api[0].arn
      container_name   = "api"
      container_port   = var.service_port
    }
  }

  lifecycle {
    # Autoscaling adjusts desired_count at runtime; ignore to avoid plan drift.
    ignore_changes = [desired_count]
  }

  tags = {
    Environment = var.environment
    Service     = "api"
  }

  depends_on = [
    aws_iam_role_policy_attachment.ecs_execution_managed,
    aws_iam_role_policy.ecs_execution_secrets,
  ]
}

resource "aws_ecs_service" "worker" {
  name                               = local.worker_name
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.worker.arn
  desired_count                      = var.worker_desired_count
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 50
  deployment_maximum_percent         = 200

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.service.id]
    assign_public_ip = false
  }

  lifecycle {
    ignore_changes = [desired_count]
  }

  tags = {
    Environment = var.environment
    Service     = "worker"
  }

  depends_on = [
    aws_iam_role_policy_attachment.ecs_execution_managed,
    aws_iam_role_policy.ecs_execution_secrets,
  ]
}

# ─── Outputs ─────────────────────────────────────────────────────────────────

output "ecs_api_service_name" {
  description = "ECS API service name — pass as api_service_name to enable autoscaling"
  value       = aws_ecs_service.api.name
}

output "ecs_worker_service_name" {
  description = "ECS worker service name — pass as worker_service_name to enable autoscaling"
  value       = aws_ecs_service.worker.name
}
