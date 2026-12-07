/**
 * Иллюстрация для экрана технических работ.
 *
 * Векторная, в палитре сайта (изумрудный блок, янтарные инструменты):
 * не тянет лишний файл, остаётся резкой на любом экране и не спорит
 * с сезонными темами — фон прозрачный.
 */
export function MaintenanceArt({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 520 280"
      className={className}
      role="img"
      aria-label="Изумрудный блок, гаечный ключ и шестерня — сайт на обслуживании"
    >
      <defs>
        <linearGradient id="mt-cube-top" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#4ade80" />
          <stop offset="1" stopColor="#10b981" />
        </linearGradient>
        <linearGradient id="mt-cube-left" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#059669" />
          <stop offset="1" stopColor="#036b52" />
        </linearGradient>
        <linearGradient id="mt-cube-right" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#047857" />
          <stop offset="1" stopColor="#023f33" />
        </linearGradient>
        <radialGradient id="mt-glow" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fbbf24" stopOpacity="0.2" />
          <stop offset="1" stopColor="#fbbf24" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="mt-grid-fade" cx="0.5" cy="0.5" r="0.55">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.9" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <mask id="mt-grid-mask">
          <rect width="520" height="280" fill="url(#mt-grid-fade)" />
        </mask>
        <pattern
          id="mt-tape"
          width="18"
          height="18"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="18" height="18" fill="#1e293b" />
          <rect width="9" height="18" fill="#fbbf24" />
        </pattern>
      </defs>

      <ellipse cx="260" cy="158" rx="205" ry="104" fill="url(#mt-glow)" />

      {/* Чертёжная сетка с растворяющимися краями */}
      <g mask="url(#mt-grid-mask)" stroke="#94a3b8" strokeOpacity="0.14" strokeWidth="1">
        <path d="M40 40h440M40 80h440M40 120h440M40 160h440M40 200h440" />
        <path d="M60 24v192M140 24v192M220 24v192M300 24v192M380 24v192M460 24v192" />
      </g>

      {/* Шестерня */}
      <g transform="translate(398 88)" opacity="0.45">
        <g fill="#fbbf24">
          <rect x="-5" y="-39" width="10" height="13" rx="3" />
          <rect x="-5" y="26" width="10" height="13" rx="3" />
          <rect x="-39" y="-5" width="13" height="10" rx="3" />
          <rect x="26" y="-5" width="13" height="10" rx="3" />
          <g transform="rotate(45)">
            <rect x="-5" y="-39" width="10" height="13" rx="3" />
            <rect x="-5" y="26" width="10" height="13" rx="3" />
            <rect x="-39" y="-5" width="13" height="10" rx="3" />
            <rect x="26" y="-5" width="13" height="10" rx="3" />
          </g>
        </g>
        <circle r="25" fill="none" stroke="#fbbf24" strokeWidth="7" />
      </g>

      {/* Малый блок */}
      <g transform="translate(108 104) scale(0.5)">
        <polygon points="0,-44 44,0 0,44 -44,0" fill="#38bdf8" opacity="0.9" />
        <polygon points="-44,0 0,44 0,88 -44,44" fill="#0284c7" />
        <polygon points="0,44 44,0 44,44 0,88" fill="#0369a1" />
      </g>

      {/* Основной куб */}
      <g>
        <polygon points="260,58 350,104 260,150 170,104" fill="url(#mt-cube-top)" />
        <polygon points="170,104 260,150 260,224 170,178" fill="url(#mt-cube-left)" />
        <polygon points="260,150 350,104 350,178 260,224" fill="url(#mt-cube-right)" />
        <g stroke="#ecfdf5" strokeOpacity="0.18" strokeWidth="2" fill="none">
          <polygon points="260,58 350,104 260,150 170,104" />
          <path d="M170 104v74l90 46 90-46v-74" />
          <path d="M260 150v74" />
        </g>
      </g>

      {/* Гаечный ключ с открытым зевом */}
      <g transform="translate(262 100) rotate(-40)">
        <rect x="-6.5" y="-2" width="13" height="72" rx="6.5" fill="#fbbf24" />
        <rect x="-6.5" y="-2" width="5" height="72" rx="2.5" fill="#ffffff" fillOpacity="0.22" />
        <path
          fillRule="evenodd"
          fill="#fbbf24"
          d="M0-23a23 23 0 1 1 0 46a23 23 0 1 1 0-46Z M-9.5-30h19v24h-19Z"
        />
        <path
          fill="none"
          stroke="#ffffff"
          strokeOpacity="0.22"
          strokeWidth="2"
          d="M0-23a23 23 0 1 0 0 46"
        />
      </g>

      {/* Искры */}
      <g fill="#fde68a">
        <path d="M352 46l3 8 8 3-8 3-3 8-3-8-8-3 8-3z" />
        <path d="M156 62l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" opacity="0.85" />
        <path d="M412 186l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" opacity="0.7" />
      </g>

      {/* Оградительная лента */}
      <g>
        <rect x="98" y="238" width="324" height="16" rx="8" fill="url(#mt-tape)" opacity="0.85" />
        <rect
          x="98"
          y="238"
          width="324"
          height="16"
          rx="8"
          fill="none"
          stroke="#0b1220"
          strokeOpacity="0.4"
        />
      </g>
    </svg>
  );
}
