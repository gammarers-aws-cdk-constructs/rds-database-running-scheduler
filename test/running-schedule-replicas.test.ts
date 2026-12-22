import {
  parseReplicaReference,
  planReplicaProcessUnits,
  replicaRelationFromDescribe,
  type ReplicaRelation,
  type ReplicaTarget,
} from '../src/funcs/core/running-schedule-replicas';

const ACCOUNT = '123456789012';
const REGION = 'ap-northeast-1';

const dbTarget = (
  identifier: string,
  region: string = REGION,
  account: string = ACCOUNT,
): ReplicaTarget => ({
  arn: `arn:aws:rds:${region}:${account}:db:${identifier}`,
  identifier,
  region,
  account,
  type: 'db',
});

const clusterTarget = (identifier: string): ReplicaTarget => ({
  arn: `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:${identifier}`,
  identifier,
  region: REGION,
  account: ACCOUNT,
  type: 'cluster',
});

const relation = (
  replicaIdentifiers: readonly string[] = [],
  sourceIdentifier: string | undefined = undefined,
): ReplicaRelation => ({
  replicaIdentifiers,
  sourceIdentifier,
});

describe('parseReplicaReference', () => {
  it.each([
    {
      name: 'an identifier in the source region',
      reference: 'replica-db',
      expected: { identifier: 'replica-db', region: REGION, account: ACCOUNT },
    },
    {
      name: 'a same-account ARN',
      reference: `arn:aws:rds:us-east-1:${ACCOUNT}:db:replica-db`,
      expected: { identifier: 'replica-db', region: 'us-east-1', account: ACCOUNT },
    },
    {
      name: 'a cross-account ARN',
      reference: 'arn:aws:rds:us-east-1:210987654321:db:replica-db',
      expected: { identifier: 'replica-db', region: 'us-east-1', account: '210987654321' },
    },
  ])('parses $name', ({ reference, expected }) => {
    expect(parseReplicaReference(reference, { region: REGION, account: ACCOUNT })).toEqual(expected);
  });

  it.each([
    { name: 'an empty string', reference: '' },
    { name: 'whitespace', reference: '   ' },
    { name: 'an ARN without a region', reference: 'arn:aws:rds::123456789012:db:replica-db' },
  ])('returns undefined for $name', ({ reference }) => {
    expect(parseReplicaReference(reference, { region: REGION, account: ACCOUNT })).toBeUndefined();
  });
});

describe('replicaRelationFromDescribe', () => {
  it('reads replica identifiers and the source identifier', () => {
    expect(replicaRelationFromDescribe({
      ReadReplicaDBInstanceIdentifiers: ['replica-db'],
      ReadReplicaSourceDBInstanceIdentifier: 'source-db',
    })).toEqual({
      replicaIdentifiers: ['replica-db'],
      sourceIdentifier: 'source-db',
    });
  });

  it('treats missing replica fields as a standalone instance', () => {
    expect(replicaRelationFromDescribe({})).toEqual({
      replicaIdentifiers: [],
      sourceIdentifier: undefined,
    });
  });

  it('drops blank replica identifiers and a blank source identifier', () => {
    expect(replicaRelationFromDescribe({
      ReadReplicaDBInstanceIdentifiers: [' ', 'replica-db'],
      ReadReplicaSourceDBInstanceIdentifier: '  ',
    })).toEqual({
      replicaIdentifiers: ['replica-db'],
      sourceIdentifier: undefined,
    });
  });
});

describe('planReplicaProcessUnits', () => {
  const source = dbTarget('source-db');
  const replica = dbTarget('replica-db');
  const standalone = dbTarget('standalone-db');
  const cluster = clusterTarget('test-cluster');
  const searched = [REGION, 'us-east-1'];

  it('keeps standalone instances and clusters as separate units', () => {
    expect(planReplicaProcessUnits(
      [standalone, cluster],
      new Map([[standalone.arn, relation()]]),
      searched,
      'Stop',
    )).toEqual([
      { members: [{ arn: standalone.arn, skipReason: undefined }] },
      { members: [{ arn: cluster.arn, skipReason: undefined }] },
    ]);
  });

  it('stops replicas before the source when the whole group is tagged', () => {
    const relations = new Map<string, ReplicaRelation>([
      [source.arn, relation(['replica-db'])],
      [replica.arn, relation([], 'source-db')],
    ]);

    expect(planReplicaProcessUnits([source, replica], relations, searched, 'Stop')).toEqual([
      {
        members: [
          { arn: replica.arn, skipReason: undefined },
          { arn: source.arn, skipReason: undefined },
        ],
      },
    ]);
  });

  it('starts the source before replicas when the whole group is tagged', () => {
    const relations = new Map<string, ReplicaRelation>([
      [source.arn, relation(['replica-db'])],
      [replica.arn, relation([], 'source-db')],
    ]);

    expect(planReplicaProcessUnits([replica, source], relations, searched, 'Start')).toEqual([
      {
        members: [
          { arn: source.arn, skipReason: undefined },
          { arn: replica.arn, skipReason: undefined },
        ],
      },
    ]);
  });

  it('stops a cascaded replica before its parent replica and the source', () => {
    const child = dbTarget('replica-child');
    const relations = new Map<string, ReplicaRelation>([
      [source.arn, relation(['replica-db'])],
      [replica.arn, relation(['replica-child'], 'source-db')],
      [child.arn, relation([], 'replica-db')],
    ]);

    expect(planReplicaProcessUnits([source, replica, child], relations, searched, 'Stop')).toEqual([
      {
        members: [
          { arn: child.arn, skipReason: undefined },
          { arn: replica.arn, skipReason: undefined },
          { arn: source.arn, skipReason: undefined },
        ],
      },
    ]);
  });

  it('starts a cascaded group from the source toward the leaf replica', () => {
    const child = dbTarget('replica-child');
    const relations = new Map<string, ReplicaRelation>([
      [source.arn, relation(['replica-db'])],
      [replica.arn, relation(['replica-child'], 'source-db')],
      [child.arn, relation([], 'replica-db')],
    ]);

    expect(planReplicaProcessUnits([child, replica, source], relations, searched, 'Start')).toEqual([
      {
        members: [
          { arn: source.arn, skipReason: undefined },
          { arn: replica.arn, skipReason: undefined },
          { arn: child.arn, skipReason: undefined },
        ],
      },
    ]);
  });

  it('skips a replica whose source identifier cannot be parsed', () => {
    const unreadableReplica = dbTarget('replica-db');
    const relations = new Map<string, ReplicaRelation>([
      [unreadableReplica.arn, relation([], 'arn:')],
    ]);

    expect(planReplicaProcessUnits([unreadableReplica], relations, searched, 'Stop')).toEqual([
      {
        members: [{
          arn: unreadableReplica.arn,
          skipReason: 'Cannot stop DB replica-db: replica order cannot be established because a replica reference is invalid.',
        }],
      },
    ]);
  });

  it('skips a circular replica chain', () => {
    const left = dbTarget('left-db');
    const right = dbTarget('right-db');
    const relations = new Map<string, ReplicaRelation>([
      [left.arn, relation(['right-db'], 'right-db')],
      [right.arn, relation(['left-db'], 'left-db')],
    ]);

    expect(planReplicaProcessUnits([left, right], relations, searched, 'Stop')).toEqual([
      {
        members: [
          {
            arn: left.arn,
            skipReason: 'Cannot stop DB left-db: replica order cannot be established because the replica chain is circular.',
          },
          {
            arn: right.arn,
            skipReason: 'Cannot stop DB right-db: replica order cannot be established because the replica chain is circular.',
          },
        ],
      },
    ]);
  });

  it('orders a cross-region replica with its source when both regions are searched', () => {
    const remote = dbTarget('replica-db', 'us-east-1');
    const relations = new Map<string, ReplicaRelation>([
      [source.arn, relation([remote.arn])],
      [remote.arn, relation([], source.arn)],
    ]);

    expect(planReplicaProcessUnits([source, remote], relations, searched, 'Stop')).toEqual([
      {
        members: [
          { arn: remote.arn, skipReason: undefined },
          { arn: source.arn, skipReason: undefined },
        ],
      },
    ]);
  });

  it.each([
    {
      name: 'the source is tagged and the replica is not',
      targets: [source],
      relations: new Map([[source.arn, relation(['replica-db'])]]),
      mode: 'Stop' as const,
      expected: [{
        members: [{
          arn: source.arn,
          skipReason: 'Cannot stop DB source-db: replica order cannot be established because replica-db is not a tagged target.',
        }],
      }],
    },
    {
      name: 'the replica is tagged and the source is not',
      targets: [replica],
      relations: new Map([[replica.arn, relation([], 'source-db')]]),
      mode: 'Start' as const,
      expected: [{
        members: [{
          arn: replica.arn,
          skipReason: 'Cannot start DB replica-db: replica order cannot be established because source-db is not a tagged target.',
        }],
      }],
    },
    {
      name: 'a cascaded replica is not tagged',
      targets: [source, replica],
      relations: new Map<string, ReplicaRelation>([
        [source.arn, relation(['replica-db'])],
        [replica.arn, relation(['replica-child'], 'source-db')],
      ]),
      mode: 'Stop' as const,
      expected: [{
        members: [
          {
            arn: source.arn,
            skipReason: 'Cannot stop DB source-db: replica order cannot be established because replica-child is not a tagged target.',
          },
          {
            arn: replica.arn,
            skipReason: 'Cannot stop DB replica-db: replica order cannot be established because replica-child is not a tagged target.',
          },
        ],
      }],
    },
    {
      name: 'the replica is in another account',
      targets: [source],
      relations: new Map([[
        source.arn,
        relation(['arn:aws:rds:ap-northeast-1:210987654321:db:replica-db']),
      ]]),
      mode: 'Stop' as const,
      expected: [{
        members: [{
          arn: source.arn,
          skipReason: 'Cannot stop DB source-db: replica order cannot be established because replica-db is in another account.',
        }],
      }],
    },
    {
      name: 'the replica is outside the searched regions',
      targets: [source],
      relations: new Map([[
        source.arn,
        relation([`arn:aws:rds:eu-west-1:${ACCOUNT}:db:replica-db`]),
      ]]),
      mode: 'Stop' as const,
      expected: [{
        members: [{
          arn: source.arn,
          skipReason: 'Cannot stop DB source-db: replica order cannot be established because replica-db is outside the searched regions.',
        }],
      }],
    },
  ])('skips the discovered members when $name', ({ targets, relations, mode, expected }) => {
    expect(planReplicaProcessUnits(targets, relations, searched, mode)).toEqual(expected);
  });
});
