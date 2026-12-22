import { App, Duration, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Topic } from 'aws-cdk-lib/aws-sns';
import {
  RDSDatabaseRunningScheduleStack,
  type RDSDatabaseRunningSchedulerSaturationDetectionProps,
} from '../src';
import { baseProps, expectSchedulerWiring } from './stack-helpers';

const alarmTopicArn = 'arn:aws:sns:ap-northeast-1:123456789012:alarm-topic';
const functionTimeoutMs = Duration.minutes(15).toMilliseconds();
const p95Threshold = Math.round(functionTimeoutMs * 0.8);
const p99Threshold = Math.round(functionTimeoutMs * 0.9);

const synthesize = (saturationDetection?: RDSDatabaseRunningSchedulerSaturationDetectionProps): Template => {
  const app = new App();
  const stack = new RDSDatabaseRunningScheduleStack(app, 'RDSDatabaseRunningScheduleStack', {
    ...baseProps,
    saturationDetection,
  });
  return Template.fromStack(stack);
};

describe('saturation detection off', () => {
  it.each([
    { name: 'is omitted', saturationDetection: undefined },
    { name: 'is not enabled', saturationDetection: {} },
    { name: 'is explicitly disabled', saturationDetection: { enabled: false } },
  ])('Should create no Duration alarms when saturation detection $name', ({ saturationDetection }) => {
    const template = synthesize(saturationDetection);

    template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    template.resourceCountIs('AWS::SNS::Topic', 0);
  });
});

describe('enabled without an alarm topic', () => {
  const template = synthesize({ enabled: true });

  it('Should alarm when p95 Duration nears the function timeout', () => {
    const [functionLogicalId] = Object.keys(template.findResources('AWS::Lambda::Function'));

    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/Lambda',
      MetricName: 'Duration',
      ExtendedStatistic: 'p95',
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      Threshold: p95Threshold,
      Dimensions: [{ Name: 'FunctionName', Value: { Ref: functionLogicalId } }],
    });
  });

  it('Should alarm when p99 Duration nears the function timeout', () => {
    const [functionLogicalId] = Object.keys(template.findResources('AWS::Lambda::Function'));

    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/Lambda',
      MetricName: 'Duration',
      ExtendedStatistic: 'p99',
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      Threshold: p99Threshold,
      Dimensions: [{ Name: 'FunctionName', Value: { Ref: functionLogicalId } }],
    });
  });

  it('Should create only the two Duration alarms', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
  });

  it('Should neither create an SNS topic nor attach alarm actions', () => {
    template.resourceCountIs('AWS::SNS::Topic', 0);
    template.allResourcesProperties('AWS::CloudWatch::Alarm', {
      AlarmActions: Match.absent(),
    });
  });

  it('Should keep the shared scheduler wiring', () => {
    expectSchedulerWiring(template, 'ENABLED');
  });
});

describe('enabled with an alarm topic', () => {
  const app = new App();
  const topicStack = new Stack(app, 'TopicStack');
  const alarmTopic = Topic.fromTopicArn(topicStack, 'AlarmTopic', alarmTopicArn);
  const stack = new RDSDatabaseRunningScheduleStack(app, 'RDSDatabaseRunningScheduleStack', {
    ...baseProps,
    saturationDetection: { enabled: true, alarmTopic },
  });
  const template = Template.fromStack(stack);

  it('Should notify the given topic from every alarm without creating a topic', () => {
    template.resourceCountIs('AWS::SNS::Topic', 0);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
    template.allResourcesProperties('AWS::CloudWatch::Alarm', {
      AlarmActions: [alarmTopicArn],
    });
  });

  it('Should match snapshot', () => {
    expect(template.toJSON()).toMatchSnapshot();
  });
});
