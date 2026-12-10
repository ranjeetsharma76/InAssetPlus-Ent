import React from 'react';
import {
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  Legend,
} from 'recharts';
import { ItamYoyProcurementResponse } from '../../types/itamEam.ts';

interface ItamYoyProcurementChartProps {
  data: ItamYoyProcurementResponse | null;
  heightClass?: string;
  targetForecastFy?: string;
  targetForecastCapex?: number;
}

const formatCompactINR = (val: number) => {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(1)} L`;
  if (Math.abs(num) >= 1e3) return `₹${(num / 1e3).toFixed(0)}k`;
  return `₹${Math.round(num)}`;
};

const formatFullINR = (val: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);

export const ItamYoyProcurementChart: React.FC<ItamYoyProcurementChartProps> = ({
  data,
  heightClass = 'h-60',
  targetForecastFy,
  targetForecastCapex,
}) => {
  if (!data || !data.fiscal_years || data.fiscal_years.length === 0) {
    return (
      <div className={`${heightClass} flex items-center justify-center text-xs text-slate-400`}>
        No multi-year IT acquisition history recorded yet.
      </div>
    );
  }

  const chartRows = data.fiscal_years.map((fy) => ({
    label: fy.label,
    fiscal_year: fy.fiscal_year,
    realized_spend: fy.realized_spend,
    pipeline_spend: fy.pipeline_spend,
    forecast_capex:
      targetForecastFy && fy.fiscal_year === targetForecastFy && typeof targetForecastCapex === 'number'
        ? Math.round(targetForecastCapex)
        : 0,
    unit_count: fy.unit_count,
    pipeline_units: fy.pipeline_units,
    yoy_spend_delta_pct: fy.yoy_spend_delta_pct,
  }));

  if (
    targetForecastFy &&
    typeof targetForecastCapex === 'number' &&
    targetForecastCapex > 0 &&
    !chartRows.some((r) => r.fiscal_year === targetForecastFy)
  ) {
    chartRows.push({
      label: `FY ${targetForecastFy} (Plan)`,
      fiscal_year: targetForecastFy,
      realized_spend: 0,
      pipeline_spend: 0,
      forecast_capex: Math.round(targetForecastCapex),
      unit_count: 0,
      pipeline_units: 0,
      yoy_spend_delta_pct: null,
    });
  }

  const hasForecastSeries = chartRows.some((r) => r.forecast_capex > 0);
  const hasPipelineSeries = chartRows.some((r) => r.pipeline_spend > 0);

  return (
    <div className={`${heightClass} w-full`}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={chartRows} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" opacity={0.45} vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: '#64748b' }}
            axisLine={false}
            tickLine={false}
          />
          <YAxis
            yAxisId="spend"
            tickFormatter={(v) => formatCompactINR(v)}
            tick={{ fontSize: 10, fill: '#64748b' }}
            axisLine={false}
            tickLine={false}
          />
          <YAxis
            yAxisId="units"
            orientation="right"
            tick={{ fontSize: 10, fill: '#0284c7' }}
            axisLine={false}
            tickLine={false}
            width={34}
          />
          <RechartsTooltip
            formatter={(val: any, name: any) => {
              if (String(name).includes('Units')) {
                return [`${Number(val)} assets`, name];
              }
              return [formatFullINR(Number(val)), name];
            }}
            labelFormatter={(label, payload) => {
              const row = payload?.[0]?.payload;
              if (!row) return String(label);
              const delta =
                row.yoy_spend_delta_pct !== null && row.yoy_spend_delta_pct !== undefined
                  ? ` (${row.yoy_spend_delta_pct >= 0 ? '+' : ''}${row.yoy_spend_delta_pct}% YoY)`
                  : '';
              return `${label}${delta}`;
            }}
            contentStyle={{
              fontSize: '12px',
              borderRadius: '10px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#0f172a',
              color: '#f8fafc',
            }}
          />
          <Legend wrapperStyle={{ fontSize: '11px' }} />
          <Bar
            yAxisId="spend"
            dataKey="realized_spend"
            name="Realized IT Spend"
            stackId="capex"
            fill="#2563eb"
            radius={[0, 0, 0, 0]}
            maxBarSize={36}
          />
          {hasPipelineSeries && (
            <Bar
              yAxisId="spend"
              dataKey="pipeline_spend"
              name="Open PO Pipeline"
              stackId="capex"
              fill="#f59e0b"
              radius={[4, 4, 0, 0]}
              maxBarSize={36}
            />
          )}
          {hasForecastSeries && (
            <Bar
              yAxisId="spend"
              dataKey="forecast_capex"
              name="Planned FY CapEx"
              fill="#6366f1"
              radius={[4, 4, 0, 0]}
              maxBarSize={36}
            />
          )}
          <Line
            yAxisId="units"
            type="monotone"
            dataKey="unit_count"
            name="Units Acquired"
            stroke="#0ea5e9"
            strokeWidth={2}
            dot={{ r: 3.5, fill: '#0ea5e9' }}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
};
