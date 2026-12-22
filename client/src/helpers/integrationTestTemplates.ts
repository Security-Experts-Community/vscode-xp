export type IntegrationTestKind = 'correlation' | 'enrichment' | 'aggregation';

export function createIntegrationTestCode(kind: IntegrationTestKind, ruleName: string): string {
  const condition = kind === 'enrichment' ? {} : {
    [kind === 'aggregation' ? 'aggregation_name' : 'correlation_name']: ruleName
  };
  return '# Test\ntable_list default\nexpect 1 ' + JSON.stringify(condition);
}

export function createWhitelistingTestCode(ruleName: string): string {
  return '# Whitelisting\ntable_list default\ntable_list ' + JSON.stringify({
    Common_whitelist_auto: [{ rule: ruleName, specific_value: '' }]
  }, null, 4) + '\nexpect not ' + JSON.stringify({ correlation_name: ruleName }, null, 4);
}
