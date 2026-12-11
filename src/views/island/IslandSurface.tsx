// 灵动岛岛体背景：连续凹形肩部 + 纯黑 / 液态毛玻璃双材质 + AI/翻译底部呼吸流光带。
//
// 贴边凹形肩部移植自 Bloom（https://github.com/little-systems/bloom ，GPL-3.0）；
// 悬浮脱离两段过渡（先收平肩部再脱离顶边）、液态毛玻璃亮边与底部紫蓝呼吸光波参考 Nusa 1.3。

import { memo } from 'react';

import './edge-surface.css';

export const IslandSurface = memo(function IslandSurface({
  flares = true,
  glass = false,
  wave = false,
  waveBusy = false,
}: {
  flares?: boolean;
  glass?: boolean;
  wave?: boolean;
  waveBusy?: boolean;
}) {
  return (
    <div
      className={`isl-surface${flares ? ' show-flares' : ''}${glass ? ' is-glass' : ''}`}
      aria-hidden="true"
    >
      <span className="isl-surface__flare isl-surface__flare--start" />
      <span className="isl-surface__flare isl-surface__flare--end" />
      {wave && (
        <span className={`isl-surface__wave${waveBusy ? ' is-busy' : ''}`}>
          <i className="isl-surface__flow" />
          <i className="isl-surface__orb isl-surface__orb--1" />
          <i className="isl-surface__orb isl-surface__orb--2" />
        </span>
      )}
    </div>
  );
});
