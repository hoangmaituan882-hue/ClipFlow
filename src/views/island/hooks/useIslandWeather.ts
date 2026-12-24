// 灵动岛天气领域控制器：订阅天气快照、按需拉取与城市/卡片尺寸持久化管理。

import { useCallback, useEffect, useMemo, useState } from 'react';

import { useEvent } from '@/lib/events';
import { island } from '@/lib/ipc/workspace';
import { useSettingsStore } from '@/lib/settings';
import type { WeatherCity, WeatherSnapshot } from '@/lib/types';

import type { IslandPanelId } from '../islandData';
import type { WeatherCardSize } from '../IslandWeatherPanel';
import type { ToolbarPanel } from '../toolbarLayout';

export interface UseIslandWeatherOptions {
  weatherWidgetOn: boolean;
  weatherCompact: boolean;
  weatherCities: WeatherCity[];
  weatherSelected: number;
  weatherSize: WeatherCardSize;
  mode: 'collapsed' | 'peek' | 'expanded';
  active: IslandPanelId;
  dropdown: ToolbarPanel | null;
  onClearWeatherCustomSize: () => void;
}

export function useIslandWeather({
  weatherWidgetOn,
  weatherCompact,
  weatherCities,
  weatherSelected,
  weatherSize,
  mode,
  active,
  dropdown,
  onClearWeatherCustomSize,
}: UseIslandWeatherOptions) {
  const [weatherSnap, setWeatherSnap] = useState<WeatherSnapshot | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [weatherTyping, setWeatherTyping] = useState(false);

  useEvent('island-weather', (snap) => {
    setWeatherSnap(snap);
    setWeatherError(null);
    setWeatherLoading(false);
  });

  const weatherCityKey = useMemo(() => {
    if (weatherSelected >= 0 && weatherSelected < weatherCities.length) {
      const c = weatherCities[weatherSelected]!;
      return `${weatherSelected}:${c.locationId || `${c.latitude.toFixed(2)},${c.longitude.toFixed(2)}`}`;
    }
    return 'auto';
  }, [weatherSelected, weatherCities]);

  const loadWeather = useCallback((force = false) => {
    setWeatherLoading(true);
    setWeatherError(null);
    void island
      .weatherGet(force)
      .then((snap) => {
        setWeatherSnap(snap);
        setWeatherLoading(false);
      })
      .catch((err) => {
        setWeatherError(err instanceof Error ? err.message : String(err));
        setWeatherLoading(false);
      });
  }, []);

  // 收起态显示天气且启用天气组件时，挂载与切换城市即刻同步一次
  useEffect(() => {
    if (!weatherWidgetOn || !weatherCompact) return;
    loadWeather(false);
  }, [weatherWidgetOn, weatherCompact, weatherCityKey, loadWeather]);

  // 展开天气或 Bento 页时按需拉取（命中后端 15 分钟缓存时零网络开销）
  useEffect(() => {
    if (!weatherWidgetOn) return;
    if (dropdown === 'weather' || (mode === 'expanded' && (active === 'weather' || active === 'bento'))) {
      loadWeather(false);
    }
  }, [mode, active, dropdown, weatherWidgetOn, weatherCityKey, loadWeather]);

  const handleSelectWeatherCity = useCallback(
    (idx: number) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          d.island.weatherSelected = idx;
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  const handleAddWeatherCity = useCallback(
    (city: WeatherCity) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          const list = d.island.weatherCities ?? [];
          const existing = list.findIndex(
            (c) =>
              (c.locationId && city.locationId && c.locationId === city.locationId && c.name === city.name) ||
              (c.name === city.name && Math.abs(c.latitude - city.latitude) < 0.02 && Math.abs(c.longitude - city.longitude) < 0.02),
          );
          if (existing >= 0) {
            d.island.weatherSelected = existing;
          } else {
            const next = [...list, city].slice(0, 10);
            d.island.weatherCities = next;
            d.island.weatherSelected = next.length - 1;
          }
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  const handleCycleWeatherSize = useCallback(() => {
    const nextSize: WeatherCardSize = weatherSize === 'compact' ? 'medium' : weatherSize === 'medium' ? 'tall' : 'compact';
    void useSettingsStore
      .getState()
      .update((d) => {
        d.island.weatherCardSize = nextSize;
      })
      .catch(() => undefined);
    onClearWeatherCustomSize();
  }, [weatherSize, onClearWeatherCustomSize]);

  const handleRemoveWeatherCity = useCallback(
    (idx: number) => {
      void useSettingsStore
        .getState()
        .update((d) => {
          const list = [...(d.island.weatherCities ?? [])];
          if (idx < 0 || idx >= list.length) return;
          list.splice(idx, 1);
          d.island.weatherCities = list;
          if (d.island.weatherSelected === idx) {
            d.island.weatherSelected = -1;
          } else if (d.island.weatherSelected > idx) {
            d.island.weatherSelected -= 1;
          }
        })
        .then(() => loadWeather(false))
        .catch(() => undefined);
    },
    [loadWeather],
  );

  return {
    weatherSnap,
    weatherLoading,
    weatherError,
    weatherTyping,
    setWeatherTyping,
    loadWeather,
    handleSelectWeatherCity,
    handleAddWeatherCity,
    handleCycleWeatherSize,
    handleRemoveWeatherCity,
  };
}
