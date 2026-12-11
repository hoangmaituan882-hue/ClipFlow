// 灵动岛天气城市管理控件：支持自动定位、已存城市一键切换 / 移除，以及中英文城市实时搜索添加。

import { Check, Loader2, MapPin, Navigation, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { island } from '@/lib/ipc';
import type { Settings, WeatherCity, WeatherPlace } from '@/lib/types';

export function IslandWeatherCitiesControl({
  settings,
  set,
  align = 'start',
}: {
  settings: Settings;
  set: (mutate: (draft: Settings) => void) => void;
  align?: 'start' | 'end';
}) {
  const { t } = useTranslation();
  const cities = settings.island?.weatherCities ?? [];
  const selectedIdx = settings.island?.weatherSelected ?? -1;

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<WeatherPlace[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setBusy(false);
      setErr(null);
      return;
    }
    let cancelled = false;
    setBusy(true);
    setErr(null);
    const id = window.setTimeout(() => {
      void island
        .weatherSearchCity(q)
        .then((list) => {
          if (cancelled) return;
          setHits(list);
          setBusy(false);
        })
        .catch((e) => {
          if (cancelled) return;
          setHits([]);
          setErr(e instanceof Error ? e.message : t('island.weatherSearchErr'));
          setBusy(false);
        });
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [query, t]);

  const addCity = (city: WeatherCity) => {
    set((d) => {
      const list = [...(d.island.weatherCities ?? [])];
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
    });
    setQuery('');
    setHits([]);
  };

  const removeCity = (idx: number) => {
    set((d) => {
      const list = [...(d.island.weatherCities ?? [])];
      if (idx < 0 || idx >= list.length) return;
      list.splice(idx, 1);
      d.island.weatherCities = list;
      if (d.island.weatherSelected === idx) {
        d.island.weatherSelected = -1;
      } else if (d.island.weatherSelected > idx) {
        d.island.weatherSelected -= 1;
      }
    });
  };

  return (
    <div className="ist-cities">
      <div className={`ist-cities__chips${align === 'end' ? ' is-end' : ''}`}>
        <button
          type="button"
          className={`ist-city-chip${selectedIdx < 0 ? ' is-active' : ''}`}
          onClick={() => set((d) => void (d.island.weatherSelected = -1))}
        >
          <Navigation size={11} />
          <span>{t('island.weatherAutoCity')}</span>
          {selectedIdx < 0 && <Check size={11} />}
        </button>

        {cities.map((c, idx) => {
          const short = c.name.split('·')[0]?.trim() || c.name;
          const active = selectedIdx === idx;
          return (
            <span key={`${c.name}-${idx}`} className={`ist-city-chip is-removable${active ? ' is-active' : ''}`}>
              <button
                type="button"
                className="ist-city-chip__main"
                onClick={() => set((d) => void (d.island.weatherSelected = idx))}
              >
                <MapPin size={11} />
                <span>{short}</span>
              </button>
              <button
                type="button"
                className="ist-city-chip__del"
                aria-label={t('island.weatherRemoveCity')}
                onClick={() => removeCity(idx)}
              >
                <X size={11} />
              </button>
            </span>
          );
        })}
      </div>

      <div className="ist-cities__search">
        <div className="ist-cities__input-wrap">
          <Search size={13} className="ist-cities__sico" />
          <input
            type="text"
            value={query}
            placeholder={t('island.weatherSearchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
            className="ist-cities__input"
          />
          {busy && <Loader2 size={13} className="ist-spin" />}
          {query && !busy && (
            <button
              type="button"
              className="ist-cities__clear"
              aria-label={t('island.close')}
              onClick={() => {
                setQuery('');
                setHits([]);
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        {query.trim().length > 0 && (hits.length > 0 || err || !busy) && (
          <div className="ist-cities__pop">
            {err ? (
              <div className="ist-cities__hint">{err}</div>
            ) : hits.length === 0 ? (
              <div className="ist-cities__hint">{t('island.weatherSearchEmpty')}</div>
            ) : (
              hits.map((p, idx) => (
                <button
                  key={`${p.name}-${p.subtitle}-${idx}`}
                  type="button"
                  className="ist-cities__hit"
                  onClick={() => addCity(p.city)}
                >
                  <MapPin size={12} className="ist-cities__hpin" />
                  <span className="ist-cities__htxt">
                    <strong>{p.name}</strong>
                    {p.subtitle && <em>{p.subtitle}</em>}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
