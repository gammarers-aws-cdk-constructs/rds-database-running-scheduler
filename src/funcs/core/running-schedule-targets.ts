/**
 * Pure helpers for parsing RDS ARNs and collapsing Aurora member instances
 * onto cluster-level start/stop targets.
 *
 * Used by the running schedule Lambda so a tagged member is controlled through
 * its parent cluster even when the cluster ARN itself was not returned by
 * tag-based discovery.
 */

/**
 * Parsed metadata for an RDS resource ARN.
 */
export interface TargetInfo {
  /** Full ARN of the target RDS resource. */
  targetResource: string;
  /** DB instance or cluster identifier extracted from the ARN. */
  identifier: string;
  /** Resource kind: standalone DB instance or Aurora/multi-AZ cluster. */
  type: 'db' | 'cluster';
  /** AWS account ID extracted from the ARN. */
  account: string;
  /** AWS region extracted from the ARN (used to select the RDS client). */
  region: string;
}

/**
 * Parses an RDS ARN and extracts targeting metadata.
 *
 * Expected format: `arn:aws:rds:{region}:{account}:{type}/{identifier}`.
 *
 * @param arn Full RDS resource ARN.
 * @returns Parsed resource information including region, account, type, and identifier.
 */
export const parseRdsArn = (arn: string): TargetInfo => {
  const parts = arn.split(':');
  const type = parts[5] === 'cluster' ? 'cluster' : 'db';
  return {
    targetResource: arn,
    identifier: parts[6] ?? '',
    type,
    account: parts[4] ?? '',
    region: parts[3] ?? '',
  };
};

/**
 * Builds the parent cluster ARN for a tagged member DB instance.
 *
 * The partition, region, and account come from the member ARN so a rewritten
 * target stays in the same account and region as the discovered instance.
 *
 * @param memberArn Full ARN of the cluster member DB instance.
 * @param clusterIdentifier `DBClusterIdentifier` from DescribeDBInstances.
 * @returns Cluster ARN used for start/stop.
 */
export const buildClusterArnFromMember = (memberArn: string, clusterIdentifier: string): string => {
  const parts = memberArn.split(':');
  return `arn:${parts[1] ?? ''}:rds:${parts[3] ?? ''}:${parts[4] ?? ''}:cluster:${clusterIdentifier}`;
};

/**
 * Rewrites discovered RDS ARNs so Aurora member DB instances become their
 * parent cluster, and emits each cluster only once.
 *
 * A standalone DB instance stays as discovered. When the cluster ARN is
 * already in the list, member instances of that cluster are dropped.
 *
 * @param arns RDS resource ARNs returned by resource discovery.
 * @param dbClusterIdentifiers Map of DB instance ARN to parent cluster identifier.
 * @returns ARNs to process, preferring cluster-level operations over member instances.
 */
export const collapseClusterMemberDbs = (
  arns: readonly string[],
  dbClusterIdentifiers: ReadonlyMap<string, string | undefined>,
): string[] => {
  const collapsed: string[] = [];
  const seenClusters = new Set<string>();

  for (const arn of arns) {
    const info = parseRdsArn(arn);
    if (info.type === 'cluster') {
      if (!seenClusters.has(arn)) {
        seenClusters.add(arn);
        collapsed.push(arn);
      }
      continue;
    }

    const clusterIdentifier = dbClusterIdentifiers.get(arn);
    if (clusterIdentifier == null || clusterIdentifier === '') {
      collapsed.push(arn);
      continue;
    }

    const clusterArn = buildClusterArnFromMember(arn, clusterIdentifier);
    if (!seenClusters.has(clusterArn)) {
      seenClusters.add(clusterArn);
      collapsed.push(clusterArn);
    }
  }

  return collapsed;
};
