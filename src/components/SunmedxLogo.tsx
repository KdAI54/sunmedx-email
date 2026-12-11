import React from 'react';

interface SunmedxLogoProps {
  variant?: 'light' | 'dark';
  size?: 'sm' | 'md';
}

export const SunmedxLogo: React.FC<SunmedxLogoProps> = ({
  variant = 'light',
  size = 'md',
}) => {
  const iconSize = size === 'sm' ? 26 : 30;
  const textColor = variant === 'dark' ? 'text-white' : 'text-[#211D70]';

  return (
    <span className="inline-flex items-center gap-2.5 whitespace-nowrap shrink-0">
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 64 64"
        fill="none"
        aria-hidden="true"
        className="shrink-0"
      >
        <rect
          width="64"
          height="64"
          rx="14"
          fill={variant === 'dark' ? '#2F3A95' : '#211D70'}
        />
        <rect
          x="6"
          y="6"
          width="52"
          height="52"
          rx="10"
          stroke="#F8C72E"
          strokeWidth="2"
          strokeOpacity="0.4"
        />
        <circle cx="32" cy="21" r="7" fill="#F8C72E" />
        <path
          d="M14 27C14 25.3431 15.3431 24 17 24H47C48.6569 24 50 25.3431 50 27V44C50 45.6569 48.6569 47 47 47H17C15.3431 47 14 45.6569 14 44V27Z"
          fill={variant === 'dark' ? '#211D70' : '#211D70'}
          stroke="#FFFFFF"
          strokeWidth="3"
        />
        <path
          d="M16 26L32 37.5L48 26"
          stroke="#F8C72E"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span
        className={`font-display font-bold tracking-tight whitespace-nowrap ${
          size === 'sm' ? 'text-base' : 'text-lg'
        } ${textColor}`}
      >
        Sunmedx Email
      </span>
    </span>
  );
};
