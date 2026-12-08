import {
  Body,
  Button,
  Container,
  Head,
  Hr,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from '@react-email/components';

export interface AppQuotaAlertEmailItem {
  scriptName: string;
  status: 'limit_hit' | 'near_limit';
  dbSizeLabel: string;
  dbCapLabel: string;
  dbPercent: number;
  rowsWrittenLabel: string;
  rowsWrittenCapLabel: string;
  quotaTrips: number;
  /** Which limit was enforced, its usage and when it resets. */
  limitSummary?: string;
}

export interface AppQuotaAlertEmailTemplateProps {
  orgName: string;
  tierLabel: string;
  severity: 'limit_hit' | 'near_limit';
  apps: AppQuotaAlertEmailItem[];
  upgradeUrl: string;
  appsUrl: string;
}

const containerStyle = {
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
  lineHeight: '1.5',
  color: '#111827',
  margin: '0 auto',
  maxWidth: '560px',
  padding: '24px',
};

const cardStyle = {
  backgroundColor: '#f9fafb',
  border: '1px solid #e5e7eb',
  borderRadius: '8px',
  padding: '14px 16px',
  marginBottom: '12px',
};

const buttonStyle = {
  backgroundColor: '#111827',
  borderRadius: '8px',
  color: '#ffffff',
  display: 'inline-block',
  fontSize: '14px',
  fontWeight: '600',
  padding: '10px 18px',
  textDecoration: 'none',
};

export function AppQuotaAlertEmailTemplate({
  orgName,
  tierLabel,
  severity,
  apps,
  upgradeUrl,
  appsUrl,
}: AppQuotaAlertEmailTemplateProps) {
  const isHit = severity === 'limit_hit';
  const primaryApp = apps[0]?.scriptName ?? 'your app';
  const previewText = isHit
    ? apps.length === 1
      ? `${primaryApp} hit its ${tierLabel} hosted app limit on camelAI`
      : `${apps.length} apps in ${orgName} hit their ${tierLabel} limits on camelAI`
    : apps.length === 1
      ? `${primaryApp} is approaching its ${tierLabel} hosted app limit on camelAI`
      : `${apps.length} apps in ${orgName} are approaching their ${tierLabel} limits on camelAI`;

  return (
    <Html>
      <Head />
      <Preview>{previewText}</Preview>
      <Body>
        <Container style={containerStyle}>
          <Text style={{ fontSize: '18px', fontWeight: '600', marginBottom: '8px' }}>
            {isHit ? 'Action needed: Hosted app limit reached' : 'Heads up: Hosted app approaching limit'}
          </Text>
          <Text>
            {isHit ? (
              <>
                {apps.length === 1 ? (
                  <>
                    Your hosted app <strong>{primaryApp}</strong> in <strong>{orgName}</strong> hit its{' '}
                    <strong>{tierLabel}</strong> plan limit. <strong>No data was lost</strong>, but requests
                    that exceed the limit are currently returning HTTP 429.
                  </>
                ) : (
                  <>
                    <strong>{apps.length} hosted apps</strong> in <strong>{orgName}</strong> hit their{' '}
                    <strong>{tierLabel}</strong> plan limits. <strong>No data was lost</strong>, but requests
                    exceeding the limit are currently returning HTTP 429.
                  </>
                )}
              </>
            ) : (
              <>
                {apps.length === 1 ? (
                  <>
                    Your hosted app <strong>{primaryApp}</strong> in <strong>{orgName}</strong> is getting
                    close to its <strong>{tierLabel}</strong> plan limit.
                  </>
                ) : (
                  <>
                    <strong>{apps.length} hosted apps</strong> in <strong>{orgName}</strong> are getting close
                    to their <strong>{tierLabel}</strong> plan limits.
                  </>
                )}
              </>
            )}
          </Text>

          <Section style={{ margin: '16px 0' }}>
            {apps.map((app) => (
              <div key={app.scriptName} style={cardStyle}>
                <Text style={{ margin: '0 0 6px 0', fontWeight: '600', fontSize: '14px' }}>
                  {app.scriptName}{' '}
                  <span
                    style={{
                      color: app.status === 'limit_hit' ? '#dc2626' : '#d97706',
                      fontWeight: '600',
                    }}
                  >
                    ({app.status === 'limit_hit' ? 'Limit reached' : 'Near limit'})
                  </span>
                </Text>
                <Text style={{ margin: '0', fontSize: '13px', color: '#374151' }}>
                  Database size: <strong>{app.dbSizeLabel}</strong> / {app.dbCapLabel} ({app.dbPercent}%)
                </Text>
                <Text style={{ margin: '2px 0 0 0', fontSize: '13px', color: '#374151' }}>
                  Writes (24h): <strong>{app.rowsWrittenLabel}</strong> / {app.rowsWrittenCapLabel}
                  {app.quotaTrips > 0 ? ` · ${app.quotaTrips} blocked requests` : ''}
                </Text>
                {app.limitSummary ? (
                  <Text style={{ margin: '2px 0 0 0', fontSize: '13px', color: '#991b1b' }}>
                    {app.limitSummary}
                  </Text>
                ) : null}
              </div>
            ))}
          </Section>

          <Text>
            Upgrade your plan to raise limits immediately —{' '}
            <strong>Starter</strong> unlocks <strong>1 GB</strong> app databases &amp; <strong>5×</strong>{' '}
            daily limits, and <strong>Pro</strong> unlocks <strong>4 GB</strong> app databases &amp;{' '}
            <strong>20×</strong> daily limits. Your apps update automatically within a minute with{' '}
            <strong>no redeploy required</strong>.
          </Text>

          <Section style={{ margin: '24px 0' }}>
            <Button href={upgradeUrl} style={buttonStyle}>
              Upgrade plan in camelAI
            </Button>
          </Section>

          <Text style={{ fontSize: '13px', color: '#4b5563' }}>
            You can also inspect app usage or manage deployments in{' '}
            <Link href={appsUrl}>Apps</Link>. If an app is storing large files (like PDFs or images) in its
            database, moving them to R2 storage or deleting unused rows will also free up space.
          </Text>

          <Hr />
          <Text style={{ fontSize: '12px', color: '#6b7280' }}>
            You are receiving this alert because you are an admin of {orgName} on camelAI.
          </Text>
        </Container>
      </Body>
    </Html>
  );
}
