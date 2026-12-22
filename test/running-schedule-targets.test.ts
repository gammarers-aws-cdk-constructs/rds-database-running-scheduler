import {
  buildClusterArnFromMember,
  collapseClusterMemberDbs,
} from '../src/funcs/core/running-schedule-targets';

describe('buildClusterArnFromMember', () => {
  it('keeps the partition, region, and account of the member ARN', () => {
    expect(buildClusterArnFromMember(
      'arn:aws-cn:rds:cn-north-1:123456789012:db:my-cluster-instance-1',
      'my-cluster',
    )).toBe('arn:aws-cn:rds:cn-north-1:123456789012:cluster:my-cluster');
  });

  it('fills missing ARN parts with empty strings', () => {
    expect(buildClusterArnFromMember('arn', 'my-cluster')).toBe('arn::rds:::cluster:my-cluster');
  });
});

describe('collapseClusterMemberDbs', () => {
  const clusterArn = 'arn:aws:rds:ap-northeast-1:123456789012:cluster:my-cluster';
  const memberDbArn = 'arn:aws:rds:ap-northeast-1:123456789012:db:my-cluster-instance-1';
  const secondMemberDbArn = 'arn:aws:rds:ap-northeast-1:123456789012:db:my-cluster-instance-2';
  const standaloneDbArn = 'arn:aws:rds:ap-northeast-1:123456789012:db:standalone-db';

  it('removes cluster member DB instances when their cluster is also targeted', () => {
    const arns = [clusterArn, memberDbArn, standaloneDbArn];
    const dbClusterIdentifiers = new Map<string, string | undefined>([
      [memberDbArn, 'my-cluster'],
      [standaloneDbArn, undefined],
    ]);

    expect(collapseClusterMemberDbs(arns, dbClusterIdentifiers)).toEqual([
      clusterArn,
      standaloneDbArn,
    ]);
  });

  it('rewrites a tagged member to its parent cluster when the cluster ARN is absent', () => {
    const arns = [memberDbArn, standaloneDbArn];
    const dbClusterIdentifiers = new Map<string, string | undefined>([
      [memberDbArn, 'my-cluster'],
      [standaloneDbArn, undefined],
    ]);

    expect(collapseClusterMemberDbs(arns, dbClusterIdentifiers)).toEqual([
      clusterArn,
      standaloneDbArn,
    ]);
  });

  it('emits one cluster ARN when several members of the same cluster are tagged', () => {
    const arns = [memberDbArn, secondMemberDbArn];
    const dbClusterIdentifiers = new Map<string, string | undefined>([
      [memberDbArn, 'my-cluster'],
      [secondMemberDbArn, 'my-cluster'],
    ]);

    expect(collapseClusterMemberDbs(arns, dbClusterIdentifiers)).toEqual([clusterArn]);
  });

  it('keeps a DB instance whose parent cluster identifier is blank', () => {
    const arns = [memberDbArn];
    const dbClusterIdentifiers = new Map<string, string | undefined>([
      [memberDbArn, ''],
    ]);

    expect(collapseClusterMemberDbs(arns, dbClusterIdentifiers)).toEqual([memberDbArn]);
  });

  it('keeps a DB instance that has no Describe result', () => {
    expect(collapseClusterMemberDbs([standaloneDbArn], new Map())).toEqual([standaloneDbArn]);
  });

  it('emits a duplicated cluster ARN only once', () => {
    expect(collapseClusterMemberDbs([clusterArn, clusterArn], new Map())).toEqual([clusterArn]);
  });
});
