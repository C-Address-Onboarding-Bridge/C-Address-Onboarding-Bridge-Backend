##############################################################################
# Autoscaling for the API and worker ECS services (#1243)
#
# Target tracking on CPU for both services, and on ALB requests per target
# for the API. Min/max capacity per environment comes from the
# *_capacity variables (maps keyed by environment). Each service is scaled
# only when its name is set, so this is inert until the services exist.
# Scale-in protection and load testing: docs/autoscaling.md.
##############################################################################

locals {
  api_capacity    = lookup(var.api_capacity, var.environment, var.api_capacity["default"])
  worker_capacity = lookup(var.worker_capacity, var.environment, var.worker_capacity["default"])
  scale_api       = var.api_service_name != ""
  scale_worker    = var.worker_service_name != ""
}

# ─── API ─────────────────────────────────────────────────────────────────────

resource "aws_appautoscaling_target" "api" {
  count = local.scale_api ? 1 : 0

  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${var.api_service_name}"
  min_capacity       = local.api_capacity.min
  max_capacity       = local.api_capacity.max
}

resource "aws_appautoscaling_policy" "api_cpu" {
  count = local.scale_api ? 1 : 0

  name               = "c-address-api-${var.environment}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  resource_id        = aws_appautoscaling_target.api[0].resource_id

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    target_value       = var.api_cpu_target
    scale_out_cooldown = 60  # funding bursts: add capacity fast
    scale_in_cooldown  = 300 # remove it slowly
  }
}

# Requests per target needs the ALB; skipped when the ALB is disabled.
resource "aws_appautoscaling_policy" "api_requests" {
  count = local.scale_api && var.alb_enabled ? 1 : 0

  name               = "c-address-api-${var.environment}-requests"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  resource_id        = aws_appautoscaling_target.api[0].resource_id

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget"
      resource_label         = "${aws_lb.api[0].arn_suffix}/${aws_lb_target_group.api[0].arn_suffix}"
    }
    target_value       = var.api_requests_per_target
    scale_out_cooldown = 60
    scale_in_cooldown  = 300
  }
}

# ─── Worker ──────────────────────────────────────────────────────────────────

resource "aws_appautoscaling_target" "worker" {
  count = local.scale_worker ? 1 : 0

  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${var.worker_service_name}"
  min_capacity       = local.worker_capacity.min
  max_capacity       = local.worker_capacity.max
}

resource "aws_appautoscaling_policy" "worker_cpu" {
  count = local.scale_worker ? 1 : 0

  name               = "c-address-worker-${var.environment}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.worker[0].service_namespace
  scalable_dimension = aws_appautoscaling_target.worker[0].scalable_dimension
  resource_id        = aws_appautoscaling_target.worker[0].resource_id

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    target_value       = var.worker_cpu_target
    scale_out_cooldown = 120
    # Workers finish in-flight jobs on SIGTERM; a long cooldown avoids
    # flapping while a backlog drains.
    scale_in_cooldown = 600
  }
}
