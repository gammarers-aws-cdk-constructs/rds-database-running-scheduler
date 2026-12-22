import { Aws, Duration, RemovalPolicy, TimeZone } from 'aws-cdk-lib';
import { Effect, ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  ApplicationLogLevel,
  Architecture,
  LoggingFormat,
  ParamsAndSecretsLayerVersion,
  ParamsAndSecretsLogLevel,
  ParamsAndSecretsVersions,
  SystemLogLevel,
} from 'aws-cdk-lib/aws-lambda';
import { FilterPattern, LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Schedule as SchedulerSchedule, ScheduleExpression, ScheduleTargetInput } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { type ITopic } from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { LambdaFailureDetector } from 'lambda-failure-detector';
import { LambdaSaturationDetector } from 'lambda-saturation-detector';
import { RunningScheduleFunction } from './funcs/running-schedule-function';
import {
  DEFAULT_MAX_WAIT_SECONDS,
  DEFAULT_WAIT_INTERVAL_SECONDS,
  LOG_MARKER_RESOURCE_STATUS_UNEXPECTED,
  LOG_MARKER_RESOURCE_WAIT_TIMED_OUT,
  LOG_MARKER_SCHEDULE_EXECUTION_FAILED,
  MAX_WAIT_SECONDS_LIMIT,
  RUNNING_MODE_START,
  RUNNING_MODE_STOP,
} from './settings/consts';

/**
 * Whether Slack notifications are sent.
 */
export enum SlackNotificationEnable {
  /** Send Slack messages. */
  ENABLED = 'enabled',
  /** Skip secret lookup, Slack API calls, and related IAM grants. */
  DISABLED = 'disabled',
}

/**
 * Whether the start and stop schedules are active.
 */
export enum SchedulingEnable {
  /** Create the schedules in the enabled state. */
  ENABLED = 'enabled',
  /** Create the schedules in the disabled state. */
  DISABLED = 'disabled',
}

/**
 * Whether to post a Slack message when a resource exceeds its wait limit.
 */
export enum WaitTimeoutNotification {
  /** Post a Slack message when the per-resource wait limit is exceeded. */
  ENABLED = 'enabled',
  /** Do not post a Slack message when the per-resource wait limit is exceeded. */
  DISABLED = 'disabled',
}

/**
 * Cron schedule settings for EventBridge Scheduler.
 */
export interface Schedule {
  /** Time zone used to interpret cron fields. */
  readonly timezone: TimeZone;
  /** Minute field in cron expression. */
  readonly minute?: string;
  /** Hour field in cron expression. */
  readonly hour?: string;
  /** Weekday field in cron expression. */
  readonly week?: string;
}

/**
 * Tag filter used to discover target RDS resources.
 */
export interface TargetResource {
  /** Tag key used for resource discovery. */
  readonly tagKey: string;
  /** Tag values matched by the scheduler target query. */
  readonly tagValues: string[];
}

/**
 * Slack notification settings.
 * Notifications are off unless `enable` is {@link SlackNotificationEnable.ENABLED}.
 */
export interface SlackNotification {
  /**
   * Whether Slack notifications are enabled.
   * When {@link SlackNotificationEnable.DISABLED}, Secrets Manager lookup,
   * Slack API calls, and related IAM grants are skipped.
   * @default SlackNotificationEnable.DISABLED
   */
  readonly enable?: SlackNotificationEnable;
  /**
   * Name of the Slack API secret in AWS Secrets Manager (`token` and `channel`).
   * Required when `enable` is {@link SlackNotificationEnable.ENABLED}.
   */
  readonly secretName?: string;
  /**
   * Whether to post a Slack message when a resource exceeds `resourceWait.maxSeconds`.
   * Applies only when `enable` is {@link SlackNotificationEnable.ENABLED}.
   * @default WaitTimeoutNotification.ENABLED
   */
  readonly notifyOnWaitTimeout?: WaitTimeoutNotification;
}

/**
 * Notification channel configuration for the scheduler workflow.
 * Omit a channel (or the whole object) to disable that channel.
 * Additional channels can be added here in the future without changing top-level props.
 */
export interface Notification {
  /**
   * Optional Slack notification settings.
   * Set `slack.enable` to {@link SlackNotificationEnable.ENABLED} to send messages.
   */
  readonly slack?: SlackNotification;
}

/**
 * Per-resource wait settings for start/stop status checks.
 */
export interface ResourceWait {
  /**
   * Seconds between status checks while a resource is starting, stopping, or otherwise transitioning.
   * Must be a positive integer.
   * @default 60
   */
  readonly intervalSeconds?: number;
  /**
   * Maximum accumulated wait seconds for one resource to reach a stable state.
   * A stop that sees `backing-up` before stop is called does not use this budget.
   * Must be a positive integer, greater than or equal to `intervalSeconds`, and at most 6900
   * so the limit fires before the 2-hour durable execution timeout.
   * @default 1800
   */
  readonly maxSeconds?: number;
}

/**
 * Properties for the RDS database running scheduler construct.
 */
export interface RDSDatabaseRunningSchedulerProps {
  /** Tag filter to select RDS instances and clusters. */
  readonly targetResource: TargetResource;
  /**
   * Regions searched for tagged RDS instances and clusters.
   * Each name must be a region enabled for the account. When specified, the array
   * must not be empty and must not contain blank or duplicate names.
   * @default - every region enabled for the account
   */
  readonly targetRegions?: string[];
  /**
   * Enables or disables both start and stop schedules.
   * @default SchedulingEnable.ENABLED
   */
  readonly enableScheduling?: SchedulingEnable;
  /**
   * Optional notification channels.
   * Set `notification.slack.enable` to {@link SlackNotificationEnable.ENABLED}
   * and provide `secretName` to send Slack messages.
   */
  readonly notification?: Notification;
  /**
   * Optional per-resource wait settings.
   * Defaults to a 60-second interval and a 1800-second maximum.
   */
  readonly resourceWait?: ResourceWait;
  /** Optional override for stop schedule cron configuration. */
  readonly stopSchedule?: Schedule;
  /** Optional override for start schedule cron configuration. */
  readonly startSchedule?: Schedule;
  /**
   * Opt-in CloudWatch failure detection for the scheduler Lambda.
   *
   * Alarms are created only when `failureDetection.enabled` is `true`. They cover the
   * Lambda `Errors` and `Throttles` metrics and three log-based signals from the handler:
   * a resource wait timeout, an unexpected resource status, and any failed execution.
   * A durable execution that fails inside the handler does not always raise the Lambda
   * `Errors` metric, so the log-based alarms are the reliable signal for those failures.
   * Set `alarmTopic` to attach an existing SNS topic to every alarm. The construct never
   * creates an SNS topic, and without `alarmTopic` the alarms have no notification actions.
   * @default - no failure detection resources are created
   */
  readonly failureDetection?: RDSDatabaseRunningSchedulerFailureDetectionProps;
  /**
   * Opt-in CloudWatch saturation detection for the scheduler Lambda.
   *
   * Alarms are created only when `saturationDetection.enabled` is `true`. They watch
   * p95 and p99 Duration of each invocation that is not paused on a durable wait.
   * The durable `executionTimeout` is not measured. The p95 threshold is 80% of the
   * 15-minute function timeout, and the p99 threshold is 90% of that timeout.
   * Set `alarmTopic` to attach an existing SNS topic to both alarms. The construct
   * never creates an SNS topic, and without `alarmTopic` the alarms have no
   * notification actions.
   * @default - no saturation detection resources are created
   */
  readonly saturationDetection?: RDSDatabaseRunningSchedulerSaturationDetectionProps;
}

/**
 * Opt-in failure detection for the scheduler Lambda.
 *
 * Alarms are created only when `enabled` is `true`. `alarmTopic` is an existing
 * SNS topic. The construct never creates a topic.
 */
export interface RDSDatabaseRunningSchedulerFailureDetectionProps {
  /**
   * When true, creates failure alarms and log-based metrics.
   * @default false
   */
  readonly enabled?: boolean;
  /**
   * Existing SNS topic notified when a failure alarm enters ALARM.
   * Omit it to create the alarms without notification actions.
   */
  readonly alarmTopic?: ITopic;
}

/**
 * Opt-in saturation detection for the scheduler Lambda.
 *
 * Alarms are created only when `enabled` is `true`. `alarmTopic` is an existing
 * SNS topic. The construct never creates a topic.
 */
export interface RDSDatabaseRunningSchedulerSaturationDetectionProps {
  /**
   * When true, creates Duration alarms that fire as an invocation nears the function timeout.
   * @default false
   */
  readonly enabled?: boolean;
  /**
   * Existing SNS topic notified when a saturation alarm enters ALARM.
   * Omit it to create the alarms without notification actions.
   */
  readonly alarmTopic?: ITopic;
}

/**
 * Slack settings after applying defaults.
 * `ENABLED` includes the secret name and the timeout-notification choice.
 */
type ResolvedSlackNotification =
  | {
    readonly state: SlackNotificationEnable.ENABLED;
    readonly secretName: string;
    readonly notifyOnWaitTimeout: WaitTimeoutNotification;
  }
  | {
    readonly state: SlackNotificationEnable.DISABLED;
  };

/**
 * Resolves whether Slack notifications are enabled and which secret to use.
 *
 * @param slack Slack channel settings from construct props.
 * @returns Enabled state with a secret name, or a disabled state.
 * @throws {Error} When `slack.enable` is {@link SlackNotificationEnable.ENABLED} but `slack.secretName` is missing.
 */
const resolveSlackNotification = (
  slack: SlackNotification | undefined,
): ResolvedSlackNotification => {
  if (!slack) {
    return { state: SlackNotificationEnable.DISABLED };
  }
  if (slack.enable !== SlackNotificationEnable.ENABLED) {
    return { state: SlackNotificationEnable.DISABLED };
  }
  if (!slack.secretName) {
    throw new Error('notification.slack.secretName is required when notification.slack.enable is enabled');
  }
  return {
    state: SlackNotificationEnable.ENABLED,
    secretName: slack.secretName,
    notifyOnWaitTimeout: slack.notifyOnWaitTimeout ?? WaitTimeoutNotification.ENABLED,
  };
};

/**
 * Validated per-resource wait settings.
 */
interface ResolvedResourceWait {
  /** Seconds between status checks. */
  readonly intervalSeconds: number;
  /** Maximum accumulated wait seconds for one resource. */
  readonly maxSeconds: number;
}

/**
 * Validates per-resource wait settings during synthesis.
 *
 * Throws a plain `Error` because this runs on the jsii surface. The handler
 * checks the same limits and throws its own error type.
 *
 * @param intervalSeconds Seconds between status checks.
 * @param maxSeconds Maximum accumulated wait seconds for one resource.
 * @returns The same values when they are valid.
 * @throws {Error} When either value is not a positive integer, when `maxSeconds`
 * is less than `intervalSeconds`, or when `maxSeconds` exceeds {@link MAX_WAIT_SECONDS_LIMIT}.
 */
const resolveResourceWait = (
  intervalSeconds: number,
  maxSeconds: number,
): ResolvedResourceWait => {
  if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error('resourceWait.intervalSeconds must be a positive integer');
  }
  if (!Number.isInteger(maxSeconds) || maxSeconds <= 0) {
    throw new Error('resourceWait.maxSeconds must be a positive integer');
  }
  if (maxSeconds < intervalSeconds) {
    throw new Error('resourceWait.maxSeconds must be greater than or equal to resourceWait.intervalSeconds');
  }
  if (maxSeconds > MAX_WAIT_SECONDS_LIMIT) {
    throw new Error(`resourceWait.maxSeconds must be less than or equal to ${MAX_WAIT_SECONDS_LIMIT}`);
  }
  return { intervalSeconds, maxSeconds };
};

/**
 * Validates the regions to search during synthesis.
 *
 * Throws a plain `Error` because this runs on the jsii surface. The handler
 * checks the same limits and throws its own error type.
 *
 * @param targetRegions Regions from construct props, or `undefined` for every enabled region.
 * @returns The same regions, or an empty array when every enabled region is searched.
 * @throws {Error} When the array is empty, or contains a blank or duplicate region name.
 */
const resolveTargetRegions = (targetRegions: string[] | undefined): string[] => {
  if (targetRegions === undefined) {
    return [];
  }
  if (targetRegions.length === 0) {
    throw new Error('targetRegions must not be empty when specified');
  }
  if (targetRegions.some((region) => region.trim().length === 0)) {
    throw new Error('targetRegions must not contain blank region names');
  }
  if (new Set(targetRegions).size !== targetRegions.length) {
    throw new Error('targetRegions must not contain duplicate region names');
  }
  return targetRegions;
};

/**
 * Account-wide RDS DB instance and cluster ARNs used to scope start/stop IAM.
 * Region is `*` because tagged resources may live outside the stack region.
 *
 * @returns RDS resource ARNs for db instances and clusters in this account.
 */
const rdsControlResourceArns = (): string[] => [
  `arn:${Aws.PARTITION}:rds:*:${Aws.ACCOUNT_ID}:db:*`,
  `arn:${Aws.PARTITION}:rds:*:${Aws.ACCOUNT_ID}:cluster:*`,
];

/**
 * IAM condition that allows start/stop only on resources matching the target tag.
 *
 * @param targetResource Tag key and values used to select RDS resources.
 * @returns StringEquals condition keyed by `aws:ResourceTag/<tagKey>`.
 */
const rdsResourceTagCondition = (
  targetResource: TargetResource,
): Record<string, Record<string, string[]>> => ({
  StringEquals: {
    [`aws:ResourceTag/${targetResource.tagKey}`]: targetResource.tagValues,
  },
});

/**
 * Longest time one durable run may take, including every status wait.
 * {@link MAX_WAIT_SECONDS_LIMIT} stays under this value so the per-resource limit fires first.
 */
const DURABLE_EXECUTION_TIMEOUT = Duration.hours(2);

/** Invocation timeout. The duration alarms use this same value. */
const FUNCTION_TIMEOUT = Duration.minutes(15);

/** p95 Duration alarm fires at this fraction of {@link FUNCTION_TIMEOUT}. */
const DURATION_P95_TIMEOUT_RATIO = 0.8;

/** p99 Duration alarm fires at this fraction of {@link FUNCTION_TIMEOUT}. */
const DURATION_P99_TIMEOUT_RATIO = 0.9;

/**
 * Failed schedule invocations stay inside one cron firing.
 *
 * Two retry attempts, and an event age equal to the durable execution timeout.
 * On the default schedule the shorter gap is 11 hours 15 minutes (07:50 start
 * to 19:05 stop), so a retry that begins at the end of this window still
 * finishes before the opposite cron. A failed stop does not run again after
 * the next morning's start. These values are not configurable via props.
 */
const SCHEDULE_RETRY_ATTEMPTS = 2;
const SCHEDULE_MAX_EVENT_AGE = DURABLE_EXECUTION_TIMEOUT;

/** Week days of the default start and stop schedules. */
const DEFAULT_SCHEDULE_WEEK_DAY = 'MON-FRI';

/** CloudWatch namespace of the log-based failure metrics. */
const FAILURE_METRIC_NAMESPACE = 'RDSDatabaseRunningScheduler';

/**
 * Log-based failure signals of the handler. Each entry creates one metric filter and one alarm.
 *
 * The patterns are the markers the handler writes at the start of its ERROR logs.
 * `ScheduleExecutionFailed` is logged for every failed execution, so it also fires
 * together with the two cause-specific alarms.
 */
const RUNNING_SCHEDULER_LOG_FILTERS = Object.freeze([
  Object.freeze({
    id: LOG_MARKER_RESOURCE_WAIT_TIMED_OUT,
    filterPattern: FilterPattern.literal(`"${LOG_MARKER_RESOURCE_WAIT_TIMED_OUT}"`),
    metricNamespace: FAILURE_METRIC_NAMESPACE,
    metricName: LOG_MARKER_RESOURCE_WAIT_TIMED_OUT,
  }),
  Object.freeze({
    id: LOG_MARKER_RESOURCE_STATUS_UNEXPECTED,
    filterPattern: FilterPattern.literal(`"${LOG_MARKER_RESOURCE_STATUS_UNEXPECTED}"`),
    metricNamespace: FAILURE_METRIC_NAMESPACE,
    metricName: LOG_MARKER_RESOURCE_STATUS_UNEXPECTED,
  }),
  Object.freeze({
    id: LOG_MARKER_SCHEDULE_EXECUTION_FAILED,
    filterPattern: FilterPattern.literal(`"${LOG_MARKER_SCHEDULE_EXECUTION_FAILED}"`),
    metricNamespace: FAILURE_METRIC_NAMESPACE,
    metricName: LOG_MARKER_SCHEDULE_EXECUTION_FAILED,
  }),
] as const);

/**
 * CDK construct that provisions a durable Lambda workflow and EventBridge
 * schedules to start/stop tagged RDS databases and clusters.
 *
 * The Lambda lists the regions enabled for the account and searches each one
 * with the Resource Groups Tagging API, following each page until the last.
 * `targetRegions` limits that search. Aurora cluster member instances are
 * rewritten to their parent cluster from DescribeDBInstances, and each
 * remaining resource is controlled in the region encoded in its ARN. A tagged source
 * and its tagged read replicas are stopped from the replicas first, and
 * started from the source first. A replica chain whose order cannot be
 * established is skipped with a reason.
 *
 * A resource is checked until it reaches a stable state or its wait limit.
 * A stop that finds `backing-up` before calling stop is deferred to the next
 * stop schedule. A stop the API would reject (RDS Custom, Aurora Serverless v1,
 * or an Aurora global database cluster that is not the only cluster) is skipped.
 * Both outcomes record a reason and do not fail the run. When one resource
 * fails, the others are still processed, then the execution fails. A failed
 * schedule invocation is retried at most twice, and only while the original
 * event is less than 2 hours old, so a stop failure is not replayed after the
 * next start.
 *
 * When Slack is enabled, the Lambda posts progress, results, skip and defer
 * reasons, and, by default, a timeout message. Otherwise Secrets Manager
 * lookup, Slack API calls, and related IAM grants are skipped. When
 * `failureDetection.enabled` is `true`, CloudWatch alarms watch the Lambda
 * and the handler's failure logs. When `saturationDetection.enabled` is `true`,
 * Duration alarms watch invocations that are not paused on a durable wait.
 */
export class RDSDatabaseRunningScheduler extends Construct {
  /**
   * Failure detection alarms of the scheduler Lambda.
   * Undefined unless `failureDetection.enabled` is `true`.
   */
  public readonly failureDetector?: LambdaFailureDetector;

  /**
   * Creates a scheduler for tagged RDS resources.
   *
   * @param scope Parent construct scope.
   * @param id Construct identifier.
   * @param props Scheduler configuration, including optional Slack notification settings.
   */
  constructor(scope: Construct, id: string, props: RDSDatabaseRunningSchedulerProps) {
    super(scope, id);

    const slackNotification = resolveSlackNotification(props.notification?.slack);
    const resourceWait = resolveResourceWait(
      props.resourceWait?.intervalSeconds ?? DEFAULT_WAIT_INTERVAL_SECONDS,
      props.resourceWait?.maxSeconds ?? DEFAULT_MAX_WAIT_SECONDS,
    );
    const targetRegions = resolveTargetRegions(props.targetRegions);
    let notifySlackOnWaitTimeout = WaitTimeoutNotification.DISABLED;
    if (slackNotification.state === SlackNotificationEnable.ENABLED) {
      notifySlackOnWaitTimeout = slackNotification.notifyOnWaitTimeout;
    }

    const logGroup = new LogGroup(this, 'RunningScheduleFunctionLogGroup', {
      retention: RetentionDays.THREE_MONTHS,
      // Keep the logs after creation succeeds so failures stay investigable after a stack deletion or replacement.
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // 👇 Lambda Function
    const runningScheduleFunction = new RunningScheduleFunction(this, 'RunningScheduleFunction', {
      description: 'A function to run the scheduled RDS Database or Cluster.',
      architecture: Architecture.ARM_64,
      timeout: FUNCTION_TIMEOUT,
      memorySize: 512,
      retryAttempts: 2,
      durableConfig: {
        executionTimeout: DURABLE_EXECUTION_TIMEOUT,
        retentionPeriod: Duration.days(1),
      },
      environment: {
        WAIT_INTERVAL_SECONDS: String(resourceWait.intervalSeconds),
        MAX_WAIT_SECONDS: String(resourceWait.maxSeconds),
        TARGET_REGIONS: JSON.stringify(targetRegions),
        NOTIFY_SLACK_ON_WAIT_TIMEOUT: notifySlackOnWaitTimeout === WaitTimeoutNotification.ENABLED ? 'true' : 'false',
        ...(slackNotification.state === SlackNotificationEnable.ENABLED
          ? { SLACK_SECRET_NAME: slackNotification.secretName }
          : {}),
      },
      ...(slackNotification.state === SlackNotificationEnable.ENABLED
        ? {
          paramsAndSecrets: ParamsAndSecretsLayerVersion.fromVersion(ParamsAndSecretsVersions.V1_0_103, {
            cacheSize: 500,
            logLevel: ParamsAndSecretsLogLevel.INFO,
          }),
        }
        : {}),
      role: new Role(this, 'RunningScheduleFunctionRole', {
        description: 'A role to control the RDS Database or Cluster.',
        assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: [
          ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
          ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicDurableExecutionRolePolicy'),
        ],
      }),
      logGroup,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: SystemLogLevel.INFO,
      applicationLogLevelV2: ApplicationLogLevel.INFO,
    });
    runningScheduleFunction.addToRolePolicy(new PolicyStatement({
      sid: 'GetResources',
      effect: Effect.ALLOW,
      actions: [
        'tag:GetResources',
      ],
      resources: ['*'],
    }));
    // DescribeRegions does not support resource-level IAM. It lists the regions to search.
    runningScheduleFunction.addToRolePolicy(new PolicyStatement({
      sid: 'DescribeRegions',
      effect: Effect.ALLOW,
      actions: [
        'ec2:DescribeRegions',
      ],
      resources: ['*'],
    }));
    // DescribeDBInstances and DescribeDBClusters do not support resource-level IAM.
    runningScheduleFunction.addToRolePolicy(new PolicyStatement({
      sid: 'RdsDescribe',
      effect: Effect.ALLOW,
      actions: [
        'rds:DescribeDBInstances',
        'rds:DescribeDBClusters',
      ],
      resources: ['*'],
    }));
    runningScheduleFunction.addToRolePolicy(new PolicyStatement({
      sid: 'RdsRunningControl',
      effect: Effect.ALLOW,
      actions: [
        'rds:StartDBInstance',
        'rds:StartDBCluster',
        'rds:StopDBInstance',
        'rds:StopDBCluster',
      ],
      resources: rdsControlResourceArns(),
      conditions: rdsResourceTagCondition(props.targetResource),
    }));
    if (slackNotification.state === SlackNotificationEnable.ENABLED) {
      const slackSecret = Secret.fromSecretNameV2(this, 'SlackSecret', slackNotification.secretName);
      slackSecret.grantRead(runningScheduleFunction);
    }

    // https://docs.aws.amazon.com/lambda/latest/dg/durable-getting-started-iac.html
    const runningScheduleFunctionAlias = runningScheduleFunction.addAlias('live');

    // Created only when `failureDetection.enabled` is true. Reuses this construct's log group for the log filters.
    if (props.failureDetection?.enabled === true) {
      this.failureDetector = new LambdaFailureDetector(this, 'FailureDetector', {
        topic: props.failureDetection.alarmTopic,
        lambdaFunction: runningScheduleFunction,
        logGroup,
        logFailureFilters: [...RUNNING_SCHEDULER_LOG_FILTERS],
      });
    }

    // Created only when `saturationDetection.enabled` is true. Duration alarms use the same timeout as the function.
    if (props.saturationDetection?.enabled === true) {
      new LambdaSaturationDetector(this, 'SaturationDetection', {
        alarmTopic: props.saturationDetection.alarmTopic,
        lambdaFunction: runningScheduleFunction,
        durationNearTimeout: {
          timeout: FUNCTION_TIMEOUT,
          p95Ratio: DURATION_P95_TIMEOUT_RATIO,
          p99Ratio: DURATION_P99_TIMEOUT_RATIO,
        },
      });
    }

    // Undefined keeps the schedules enabled. Only an explicit disabled value turns them off.
    const scheduleEnabled = props.enableScheduling !== SchedulingEnable.DISABLED;

    // Each schedule invokes the durable Lambda, which discovers tagged resources,
    // starts or stops them, and waits for a stable state.
    new SchedulerSchedule(this, 'RunningStartSchedule', {
      description: 'running start schedule',
      enabled: scheduleEnabled,
      schedule: ScheduleExpression.cron({
        minute: props.startSchedule?.minute ?? '50',
        hour: props.startSchedule?.hour ?? '7',
        weekDay: props.startSchedule?.week ?? DEFAULT_SCHEDULE_WEEK_DAY,
        timeZone: props.startSchedule?.timezone ?? TimeZone.ETC_UTC,
      }),
      target: new LambdaInvoke(runningScheduleFunctionAlias, {
        retryAttempts: SCHEDULE_RETRY_ATTEMPTS,
        maxEventAge: SCHEDULE_MAX_EVENT_AGE,
        input: ScheduleTargetInput.fromObject({
          Params: {
            TagKey: props.targetResource.tagKey,
            TagValues: props.targetResource.tagValues,
            Mode: RUNNING_MODE_START,
          },
        }),
      }),
    });

    new SchedulerSchedule(this, 'RunningStopSchedule', {
      description: 'running stop schedule',
      enabled: scheduleEnabled,
      schedule: ScheduleExpression.cron({
        minute: props.stopSchedule?.minute ?? '5',
        hour: props.stopSchedule?.hour ?? '19',
        weekDay: props.stopSchedule?.week ?? DEFAULT_SCHEDULE_WEEK_DAY,
        timeZone: props.stopSchedule?.timezone ?? TimeZone.ETC_UTC,
      }),
      target: new LambdaInvoke(runningScheduleFunctionAlias, {
        retryAttempts: SCHEDULE_RETRY_ATTEMPTS,
        maxEventAge: SCHEDULE_MAX_EVENT_AGE,
        input: ScheduleTargetInput.fromObject({
          Params: {
            TagKey: props.targetResource.tagKey,
            TagValues: props.targetResource.tagValues,
            Mode: RUNNING_MODE_STOP,
          },
        }),
      }),
    });
  }
}

