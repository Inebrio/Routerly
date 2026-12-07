import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useTranslation } from 'react-i18next';
import { inertiaStrength } from '@routerly/shared';
import { CHART_COLORS, ChartTooltip, axisProps, useChartTheme } from './charts';

/**
 * Advantage of the cached model against the cached context, from 0 to twice the full-strength context: the formula
 * the engine uses (`inertiaStrength`, shared), redrawn whenever the field changes.
 */
export function InertiaCurve({ fullStrengthTokens, testId }: { fullStrengthTokens: number; testId?: string }) {
  const { t, i18n } = useTranslation();
  const theme = useChartTheme();
  const num = (n: number) => n.toLocaleString(i18n.language);
  const short = (n: number) => n.toLocaleString(i18n.language, { notation: 'compact' });
  const data = Array.from({ length: 9 }, (_, i) => {
    const tokens = (fullStrengthTokens * 2 * i) / 8;
    return { tokens, strength: inertiaStrength(tokens, fullStrengthTokens) };
  });
  const color = CHART_COLORS[0];
  return (
    <figure style={{ margin: 0 }} data-testid={testId} data-points={data.map(d => d.strength).join(',')}>
      <div className="form-label">{t('common.routingPolicies.inertia.curve')}</div>
      <ResponsiveContainer width="100%" height={120}>
        <AreaChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke={theme.grid} strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="tokens" type="number" domain={[0, fullStrengthTokens * 2]} ticks={[0, fullStrengthTokens, fullStrengthTokens * 2]} tickFormatter={v => short(Number(v))} {...axisProps(theme)} />
          <YAxis domain={[0, 1]} ticks={[0, 0.5, 1]} width={40} tickFormatter={v => `${Math.round(Number(v) * 100)}%`} {...axisProps(theme)} />
          <Tooltip
            cursor={{ stroke: theme.cursor, strokeWidth: 1 }}
            content={<ChartTooltip formatValue={v => `${Math.round(v * 100)}%`} formatLabel={l => t('common.routingPolicies.inertia.curveTokens', { tokens: num(Number(l)) })} />}
          />
          <Area type="linear" dataKey="strength" name={t('common.trace.policyDetail.strength')} stroke={color} strokeWidth={2} fill={color} fillOpacity={0.15} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
      <figcaption className="form-hint" style={{ margin: 0 }}>{t('common.routingPolicies.inertia.curveCaption', { tokens: num(fullStrengthTokens) })}</figcaption>
    </figure>
  );
}
