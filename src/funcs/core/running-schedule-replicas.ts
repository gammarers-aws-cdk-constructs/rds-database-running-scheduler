/**
 * Pure planning for RDS DB instances that take part in read replication.
 *
 * These helpers do not read the clock, environment, or AWS SDK. The Lambda
 * describes each tagged DB instance, then processes a complete replica group
 * in stop or start order. A group whose order cannot be established is skipped.
 */
import { parseRdsArn } from './running-schedule-targets';
import {
  RUNNING_MODE_START,
  type RunningMode,
} from '../../settings/consts';

/**
 * Replica fields read from DescribeDBInstances.
 */
export interface ReplicaRelation {
  /** `ReadReplicaDBInstanceIdentifiers`. Empty when the instance has no replicas. */
  readonly replicaIdentifiers: readonly string[];
  /** `ReadReplicaSourceDBInstanceIdentifier` when this instance is a replica. */
  readonly sourceIdentifier: string | undefined;
}

/**
 * One discovered resource that replica planning may group.
 */
export interface ReplicaTarget {
  /** Full ARN of the tagged resource. */
  readonly arn: string;
  /** DB instance or cluster identifier. */
  readonly identifier: string;
  /** AWS region of the resource. */
  readonly region: string;
  /** AWS account ID of the resource. */
  readonly account: string;
  /** Resource kind from the ARN. */
  readonly type: 'db' | 'cluster';
}

/**
 * One resource inside a process unit, already placed in execution order.
 */
export interface ReplicaProcessMember {
  /** Full ARN of the tagged resource. */
  readonly arn: string;
  /** Why this member is skipped. Absent when start or stop can proceed. */
  readonly skipReason: string | undefined;
}

/**
 * Resources that must run together, in the order start or stop requires.
 */
export interface ReplicaProcessUnit {
  /** Members in execution order. A standalone resource is a unit of one. */
  readonly members: readonly ReplicaProcessMember[];
}

/**
 * Account, region, and identifier of a replica or source reference.
 */
export interface ReplicaReference {
  /** DB instance identifier. */
  readonly identifier: string;
  /** AWS region of the referenced instance. */
  readonly region: string;
  /** AWS account ID of the referenced instance. */
  readonly account: string;
}

const STANDALONE_RELATION: ReplicaRelation = {
  replicaIdentifiers: [],
  sourceIdentifier: undefined,
};

const instanceKey = (account: string, region: string, identifier: string): string =>
  `${account}:${region}:${identifier}`;

const targetKey = (target: ReplicaTarget): string =>
  instanceKey(target.account, target.region, target.identifier);

const modeVerb = (mode: RunningMode): string => {
  if (mode === RUNNING_MODE_START) {
    return 'start';
  }
  return 'stop';
};

const skipReason = (mode: RunningMode, identifier: string, detail: string): string =>
  `Cannot ${modeVerb(mode)} DB ${identifier}: replica order cannot be established because ${detail}`;

const blankToUndefined = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
};

/**
 * Parses a replica or source reference from DescribeDBInstances.
 *
 * Same-region replicas are often returned as an identifier. Cross-region and
 * cross-account replicas are returned as an ARN.
 *
 * @param reference Identifier or ARN from DescribeDBInstances.
 * @param fallback Region and account of the instance that named the reference.
 * @returns Parsed reference, or `undefined` when the value is blank.
 */
export const parseReplicaReference = (
  reference: string,
  fallback: { readonly region: string; readonly account: string },
): ReplicaReference | undefined => {
  const trimmed = blankToUndefined(reference);
  if (trimmed === undefined) {
    return undefined;
  }
  if (!trimmed.startsWith('arn:')) {
    return {
      identifier: trimmed,
      region: fallback.region,
      account: fallback.account,
    };
  }
  const parsed = parseRdsArn(trimmed);
  if (parsed.identifier === '' || parsed.region === '' || parsed.account === '') {
    return undefined;
  }
  return {
    identifier: parsed.identifier,
    region: parsed.region,
    account: parsed.account,
  };
};

/**
 * Reads replica fields from one DescribeDBInstances item.
 *
 * @param instance Describe payload, or an empty object when the instance is missing.
 * @returns Replica identifiers and the source identifier.
 */
export const replicaRelationFromDescribe = (instance: {
  readonly ReadReplicaDBInstanceIdentifiers?: readonly string[];
  readonly ReadReplicaSourceDBInstanceIdentifier?: string;
}): ReplicaRelation => ({
  replicaIdentifiers: (instance.ReadReplicaDBInstanceIdentifiers ?? [])
    .map((identifier) => identifier.trim())
    .filter((identifier) => identifier.length > 0),
  sourceIdentifier: blankToUndefined(instance.ReadReplicaSourceDBInstanceIdentifier),
});

const relatedReferences = (
  target: ReplicaTarget,
  relation: ReplicaRelation,
): ReplicaReference[] => {
  const fallback = { region: target.region, account: target.account };
  const references: ReplicaReference[] = [];
  const source = relation.sourceIdentifier === undefined
    ? undefined
    : parseReplicaReference(relation.sourceIdentifier, fallback);
  if (source !== undefined) {
    references.push(source);
  }
  for (const replicaIdentifier of relation.replicaIdentifiers) {
    const replica = parseReplicaReference(replicaIdentifier, fallback);
    if (replica !== undefined) {
      references.push(replica);
    }
  }
  return references;
};

const findRoot = (parent: Map<string, string>, key: string): string => {
  let current = key;
  let next = parent.get(current);
  while (next !== undefined && next !== current) {
    current = next;
    next = parent.get(current);
  }
  return current;
};

const unionKeys = (parent: Map<string, string>, left: string, right: string): void => {
  const leftRoot = findRoot(parent, left);
  const rightRoot = findRoot(parent, right);
  if (leftRoot !== rightRoot) {
    parent.set(rightRoot, leftRoot);
  }
};

const incompleteDetail = (
  target: ReplicaTarget,
  reference: ReplicaReference,
  tagged: ReadonlyMap<string, ReplicaTarget>,
  searchedRegions: ReadonlySet<string>,
): string | undefined => {
  if (reference.account !== target.account) {
    return `${reference.identifier} is in another account.`;
  }
  if (!searchedRegions.has(reference.region)) {
    return `${reference.identifier} is outside the searched regions.`;
  }
  if (!tagged.has(instanceKey(reference.account, reference.region, reference.identifier))) {
    return `${reference.identifier} is not a tagged target.`;
  }
  return undefined;
};

const sourceOf = (
  member: ReplicaTarget,
  relations: ReadonlyMap<string, ReplicaRelation>,
): ReplicaReference | undefined => {
  const relation = relations.get(member.arn) ?? STANDALONE_RELATION;
  if (relation.sourceIdentifier === undefined) {
    return undefined;
  }
  return parseReplicaReference(relation.sourceIdentifier, {
    region: member.region,
    account: member.account,
  });
};

const childrenOf = (
  parentKey: string,
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
): ReplicaTarget[] => {
  const children = members.filter((member) => {
    const source = sourceOf(member, relations);
    return source !== undefined
      && instanceKey(source.account, source.region, source.identifier) === parentKey;
  });
  return children.sort((left, right) => left.identifier.localeCompare(right.identifier));
};

const rootsOf = (
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  memberKeys: ReadonlySet<string>,
): ReplicaTarget[] => {
  const roots = members.filter((member) => {
    const source = sourceOf(member, relations);
    return source === undefined
      || !memberKeys.has(instanceKey(source.account, source.region, source.identifier));
  });
  return roots.sort((left, right) => left.identifier.localeCompare(right.identifier));
};

const visitStopOrder = (
  node: ReplicaTarget,
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  ordered: ReplicaTarget[],
): void => {
  const key = targetKey(node);
  for (const child of childrenOf(key, members, relations)) {
    visitStopOrder(child, members, relations, ordered);
  }
  ordered.push(node);
};

const visitStartOrder = (
  node: ReplicaTarget,
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  ordered: ReplicaTarget[],
): void => {
  const key = targetKey(node);
  ordered.push(node);
  for (const child of childrenOf(key, members, relations)) {
    visitStartOrder(child, members, relations, ordered);
  }
};

const orderMembers = (
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  mode: RunningMode,
): ReplicaTarget[] | undefined => {
  const memberKeys = new Set(members.map((member) => targetKey(member)));
  const roots = rootsOf(members, relations, memberKeys);
  if (roots.length === 0) {
    return undefined;
  }
  const ordered: ReplicaTarget[] = [];
  for (const root of roots) {
    if (mode === RUNNING_MODE_START) {
      visitStartOrder(root, members, relations, ordered);
      continue;
    }
    visitStopOrder(root, members, relations, ordered);
  }
  return ordered;
};

const firstIncompleteDetail = (
  members: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  tagged: ReadonlyMap<string, ReplicaTarget>,
  searchedRegions: ReadonlySet<string>,
): string | undefined => {
  const sorted = [...members].sort((left, right) => targetKey(left).localeCompare(targetKey(right)));
  for (const member of sorted) {
    const relation = relations.get(member.arn) ?? STANDALONE_RELATION;
    const fallback = { region: member.region, account: member.account };
    const rawReferences = [
      ...(relation.sourceIdentifier === undefined ? [] : [relation.sourceIdentifier]),
      ...relation.replicaIdentifiers,
    ];
    for (const rawReference of rawReferences) {
      const reference = parseReplicaReference(rawReference, fallback);
      if (reference === undefined) {
        return 'a replica reference is invalid.';
      }
      const detail = incompleteDetail(member, reference, tagged, searchedRegions);
      if (detail !== undefined) {
        return detail;
      }
    }
  }
  return undefined;
};

const processableUnit = (members: readonly ReplicaTarget[]): ReplicaProcessUnit => ({
  members: members.map((member) => ({ arn: member.arn, skipReason: undefined })),
});

const skippedUnit = (
  members: readonly ReplicaTarget[],
  mode: RunningMode,
  detail: string,
): ReplicaProcessUnit => ({
  members: members.map((member) => ({
    arn: member.arn,
    skipReason: skipReason(mode, member.identifier, detail),
  })),
});

/**
 * Groups tagged resources so a replica chain is started or stopped in order.
 *
 * A DB instance with no replica relation stays a unit of one. A complete group
 * stops from the leaf replicas toward the source, and starts from the source
 * toward the leaves. When a related instance is missing from the tagged
 * targets, lives in another account, sits outside the searched regions, or the
 * chain is circular, every discovered member of that group is skipped.
 *
 * @param targets Deduplicated resources in discovery order.
 * @param relations Replica fields keyed by DB instance ARN.
 * @param searchedRegions Regions this run searched for tagged resources.
 * @param mode Requested operation mode.
 * @returns Process units in discovery order of their first member.
 */
export const planReplicaProcessUnits = (
  targets: readonly ReplicaTarget[],
  relations: ReadonlyMap<string, ReplicaRelation>,
  searchedRegions: readonly string[],
  mode: RunningMode,
): ReplicaProcessUnit[] => {
  const tagged = new Map<string, ReplicaTarget>();
  const parent = new Map<string, string>();
  for (const target of targets) {
    if (target.type !== 'db' || target.region === '' || target.account === '' || target.identifier === '') {
      continue;
    }
    const key = targetKey(target);
    tagged.set(key, target);
    parent.set(key, key);
  }

  for (const target of tagged.values()) {
    const relation = relations.get(target.arn) ?? STANDALONE_RELATION;
    for (const reference of relatedReferences(target, relation)) {
      const relatedKey = instanceKey(reference.account, reference.region, reference.identifier);
      if (tagged.has(relatedKey)) {
        unionKeys(parent, targetKey(target), relatedKey);
      }
    }
  }

  const membersByRoot = new Map<string, ReplicaTarget[]>();
  for (const target of tagged.values()) {
    const root = findRoot(parent, targetKey(target));
    const members = membersByRoot.get(root) ?? [];
    members.push(target);
    membersByRoot.set(root, members);
  }

  const searched = new Set(searchedRegions);
  const unitByArn = new Map<string, ReplicaProcessUnit>();
  for (const members of membersByRoot.values()) {
    const incomplete = firstIncompleteDetail(members, relations, tagged, searched);
    if (incomplete !== undefined) {
      const unit = skippedUnit(members, mode, incomplete);
      for (const member of members) {
        unitByArn.set(member.arn, unit);
      }
      continue;
    }
    const hasRelation = members.some((member) => {
      const relation = relations.get(member.arn) ?? STANDALONE_RELATION;
      return relation.replicaIdentifiers.length > 0 || relation.sourceIdentifier !== undefined;
    });
    if (!hasRelation) {
      for (const member of members) {
        unitByArn.set(member.arn, processableUnit([member]));
      }
      continue;
    }
    const ordered = orderMembers(members, relations, mode);
    const unit = ordered === undefined
      ? skippedUnit(members, mode, 'the replica chain is circular.')
      : processableUnit(ordered);
    for (const member of members) {
      unitByArn.set(member.arn, unit);
    }
  }

  const units: ReplicaProcessUnit[] = [];
  const emitted = new Set<ReplicaProcessUnit>();
  for (const target of targets) {
    const unit = unitByArn.get(target.arn) ?? processableUnit([target]);
    if (emitted.has(unit)) {
      continue;
    }
    emitted.add(unit);
    units.push(unit);
  }
  return units;
};
