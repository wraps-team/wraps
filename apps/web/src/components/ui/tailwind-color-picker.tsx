"use client";

import { Label } from "@wraps/ui/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@wraps/ui/components/ui/popover";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@wraps/ui/components/ui/tabs";
import { Check } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { Input } from "./input";

/**
 * Tailwind color palette with hex values
 */
export const tailwindColors = {
  gray: {
    50: "#f9fafb",
    100: "#f3f4f6",
    200: "#e5e7eb",
    300: "#d1d5db",
    400: "#9ca3af",
    500: "#6b7280",
    600: "#4b5563",
    700: "#374151",
    800: "#1f2937",
    900: "#111827",
  },
  red: {
    50: "#fef2f2",
    100: "#fee2e2",
    200: "#fecaca",
    300: "#fca5a5",
    400: "#f87171",
    500: "#ef4444",
    600: "#dc2626",
    700: "#b91c1c",
    800: "#991b1b",
    900: "#7f1d1d",
  },
  orange: {
    50: "#fff7ed",
    100: "#ffedd5",
    200: "#fed7aa",
    300: "#fdba74",
    400: "#fb923c",
    500: "#f97316",
    600: "#ea580c",
    700: "#c2410c",
    800: "#9a3412",
    900: "#7c2d12",
  },
  amber: {
    50: "#fffbeb",
    100: "#fef3c7",
    200: "#fde68a",
    300: "#fcd34d",
    400: "#fbbf24",
    500: "#f59e0b",
    600: "#d97706",
    700: "#b45309",
    800: "#92400e",
    900: "#78350f",
  },
  yellow: {
    50: "#fefce8",
    100: "#fef9c3",
    200: "#fef08a",
    300: "#fde047",
    400: "#facc15",
    500: "#eab308",
    600: "#ca8a04",
    700: "#a16207",
    800: "#854d0e",
    900: "#713f12",
  },
  lime: {
    50: "#f7fee7",
    100: "#ecfccb",
    200: "#d9f99d",
    300: "#bef264",
    400: "#a3e635",
    500: "#84cc16",
    600: "#65a30d",
    700: "#4d7c0f",
    800: "#3f6212",
    900: "#365314",
  },
  green: {
    50: "#f0fdf4",
    100: "#dcfce7",
    200: "#bbf7d0",
    300: "#86efac",
    400: "#4ade80",
    500: "#22c55e",
    600: "#16a34a",
    700: "#15803d",
    800: "#166534",
    900: "#14532d",
  },
  emerald: {
    50: "#ecfdf5",
    100: "#d1fae5",
    200: "#a7f3d0",
    300: "#6ee7b7",
    400: "#34d399",
    500: "#10b981",
    600: "#059669",
    700: "#047857",
    800: "#065f46",
    900: "#064e3b",
  },
  teal: {
    50: "#f0fdfa",
    100: "#ccfbf1",
    200: "#99f6e4",
    300: "#5eead4",
    400: "#2dd4bf",
    500: "#14b8a6",
    600: "#0d9488",
    700: "#0f766e",
    800: "#115e59",
    900: "#134e4a",
  },
  cyan: {
    50: "#ecfeff",
    100: "#cffafe",
    200: "#a5f3fc",
    300: "#67e8f9",
    400: "#22d3ee",
    500: "#06b6d4",
    600: "#0891b2",
    700: "#0e7490",
    800: "#155e75",
    900: "#164e63",
  },
  sky: {
    50: "#f0f9ff",
    100: "#e0f2fe",
    200: "#bae6fd",
    300: "#7dd3fc",
    400: "#38bdf8",
    500: "#0ea5e9",
    600: "#0284c7",
    700: "#0369a1",
    800: "#075985",
    900: "#0c4a6e",
  },
  blue: {
    50: "#eff6ff",
    100: "#dbeafe",
    200: "#bfdbfe",
    300: "#93c5fd",
    400: "#60a5fa",
    500: "#3b82f6",
    600: "#2563eb",
    700: "#1d4ed8",
    800: "#1e40af",
    900: "#1e3a8a",
  },
  indigo: {
    50: "#eef2ff",
    100: "#e0e7ff",
    200: "#c7d2fe",
    300: "#a5b4fc",
    400: "#818cf8",
    500: "#6366f1",
    600: "#4f46e5",
    700: "#4338ca",
    800: "#3730a3",
    900: "#312e81",
  },
  violet: {
    50: "#f5f3ff",
    100: "#ede9fe",
    200: "#ddd6fe",
    300: "#c4b5fd",
    400: "#a78bfa",
    500: "#8b5cf6",
    600: "#7c3aed",
    700: "#6d28d9",
    800: "#5b21b6",
    900: "#4c1d95",
  },
  purple: {
    50: "#faf5ff",
    100: "#f3e8ff",
    200: "#e9d5ff",
    300: "#d8b4fe",
    400: "#c084fc",
    500: "#a855f7",
    600: "#9333ea",
    700: "#7e22ce",
    800: "#6b21a8",
    900: "#581c87",
  },
  fuchsia: {
    50: "#fdf4ff",
    100: "#fae8ff",
    200: "#f5d0fe",
    300: "#f0abfc",
    400: "#e879f9",
    500: "#d946ef",
    600: "#c026d3",
    700: "#a21caf",
    800: "#86198f",
    900: "#701a75",
  },
  pink: {
    50: "#fdf2f8",
    100: "#fce7f3",
    200: "#fbcfe8",
    300: "#f9a8d4",
    400: "#f472b6",
    500: "#ec4899",
    600: "#db2777",
    700: "#be185d",
    800: "#9d174d",
    900: "#831843",
  },
  rose: {
    50: "#fff1f2",
    100: "#ffe4e6",
    200: "#fecdd3",
    300: "#fda4af",
    400: "#fb7185",
    500: "#f43f5e",
    600: "#e11d48",
    700: "#be123c",
    800: "#9f1239",
    900: "#881337",
  },
  slate: {
    50: "#f8fafc",
    100: "#f1f5f9",
    200: "#e2e8f0",
    300: "#cbd5e1",
    400: "#94a3b8",
    500: "#64748b",
    600: "#475569",
    700: "#334155",
    800: "#1e293b",
    900: "#0f172a",
  },
  zinc: {
    50: "#fafafa",
    100: "#f4f4f5",
    200: "#e4e4e7",
    300: "#d4d4d8",
    400: "#a1a1aa",
    500: "#71717a",
    600: "#52525b",
    700: "#3f3f46",
    800: "#27272a",
    900: "#18181b",
  },
  neutral: {
    50: "#fafafa",
    100: "#f5f5f5",
    200: "#e5e5e5",
    300: "#d4d4d4",
    400: "#a3a3a3",
    500: "#737373",
    600: "#525252",
    700: "#404040",
    800: "#262626",
    900: "#171717",
  },
  stone: {
    50: "#fafaf9",
    100: "#f5f5f4",
    200: "#e7e5e4",
    300: "#d6d3d1",
    400: "#a8a29e",
    500: "#78716c",
    600: "#57534e",
    700: "#44403c",
    800: "#292524",
    900: "#1c1917",
  },
};

// Common colors for quick access
export const quickColors = [
  { name: "White", value: "#ffffff" },
  { name: "Black", value: "#000000" },
  { name: "Gray 100", value: "#f3f4f6" },
  { name: "Gray 500", value: "#6b7280" },
  { name: "Gray 900", value: "#111827" },
  { name: "Red 500", value: "#ef4444" },
  { name: "Orange 500", value: "#f97316" },
  { name: "Yellow 500", value: "#eab308" },
  { name: "Green 500", value: "#22c55e" },
  { name: "Blue 500", value: "#3b82f6" },
  { name: "Indigo 500", value: "#6366f1" },
  { name: "Purple 500", value: "#a855f7" },
  { name: "Pink 500", value: "#ec4899" },
];

type TailwindColorPickerProps = {
  value: string;
  onChange: (value: string) => void;
  label?: string;
};

export function TailwindColorPicker({
  value,
  onChange,
  label,
}: TailwindColorPickerProps) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="space-y-2">
      {label && <Label>{label}</Label>}
      <Popover onOpenChange={setIsOpen} open={isOpen}>
        <PopoverTrigger
          render={
            <button
              className="flex h-9 w-full items-center gap-2 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors hover:bg-accent"
              type="button"
            >
              <div
                className="h-5 w-5 rounded border border-gray-300"
                style={{ backgroundColor: value }}
              />
              <span className="flex-1 text-left font-mono text-xs">
                {value}
              </span>
            </button>
          }
        />
        <PopoverContent align="start" className="w-80 p-0">
          <Tabs className="w-full" defaultValue="palette">
            <TabsList className="w-full rounded-none border-b">
              <TabsTrigger className="flex-1" value="palette">
                Palette
              </TabsTrigger>
              <TabsTrigger className="flex-1" value="custom">
                Custom
              </TabsTrigger>
            </TabsList>

            <TabsContent className="p-3" value="palette">
              {/* Quick colors */}
              <div className="mb-3">
                <p className="mb-2 font-medium text-muted-foreground text-xs">
                  Quick Colors
                </p>
                <div className="flex flex-wrap gap-1">
                  {quickColors.map((color) => (
                    <button
                      className={cn(
                        "relative h-6 w-6 rounded border border-gray-200 transition-transform hover:scale-110",
                        value.toLowerCase() === color.value.toLowerCase() &&
                          "ring-2 ring-primary ring-offset-1"
                      )}
                      key={color.value}
                      onClick={() => {
                        onChange(color.value);
                        setIsOpen(false);
                      }}
                      style={{ backgroundColor: color.value }}
                      title={color.name}
                      type="button"
                    >
                      {value.toLowerCase() === color.value.toLowerCase() && (
                        <Check
                          className={cn(
                            "absolute inset-0 m-auto h-3 w-3",
                            color.value === "#ffffff" ||
                              color.value === "#f3f4f6"
                              ? "text-gray-800"
                              : "text-white"
                          )}
                        />
                      )}
                    </button>
                  ))}
                </div>
              </div>

              {/* Color palette grid */}
              <div className="max-h-48 overflow-y-auto">
                <p className="mb-2 font-medium text-muted-foreground text-xs">
                  Full Palette
                </p>
                <div className="space-y-1">
                  {Object.entries(tailwindColors).map(([colorName, shades]) => (
                    <div className="flex gap-0.5" key={colorName}>
                      {Object.entries(shades).map(([shade, hex]) => (
                        <button
                          className={cn(
                            "relative h-5 w-5 rounded-sm transition-transform hover:z-10 hover:scale-125",
                            value.toLowerCase() === hex.toLowerCase() &&
                              "ring-2 ring-primary ring-offset-1"
                          )}
                          key={`${colorName}-${shade}`}
                          onClick={() => {
                            onChange(hex);
                            setIsOpen(false);
                          }}
                          style={{ backgroundColor: hex }}
                          title={`${colorName}-${shade}`}
                          type="button"
                        >
                          {value.toLowerCase() === hex.toLowerCase() && (
                            <Check
                              className={cn(
                                "absolute inset-0 m-auto h-2.5 w-2.5",
                                Number.parseInt(shade, 10) < 400
                                  ? "text-gray-800"
                                  : "text-white"
                              )}
                            />
                          )}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </TabsContent>

            <TabsContent className="space-y-3 p-3" value="custom">
              <div className="flex gap-2">
                <Input
                  className="h-10 w-14 cursor-pointer border-0 p-1"
                  onChange={(e) => onChange(e.target.value)}
                  type="color"
                  value={value}
                />
                <Input
                  className="flex-1 font-mono"
                  onChange={(e) => onChange(e.target.value)}
                  placeholder="#000000"
                  value={value}
                />
              </div>
              <p className="text-muted-foreground text-xs">
                Enter a hex color value or use the color picker
              </p>
            </TabsContent>
          </Tabs>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/**
 * Preset selector for common Tailwind values
 */
type PresetSelectorProps = {
  value: string;
  onChange: (value: string) => void;
  presets: Array<{ label: string; value: string }>;
  label?: string;
  allowCustom?: boolean;
};

export function PresetSelector({
  value,
  onChange,
  presets,
  label,
  allowCustom = true,
}: PresetSelectorProps) {
  const isCustomValue = !presets.some((p) => p.value === value);
  const [showCustom, setShowCustom] = useState(isCustomValue);

  return (
    <div className="space-y-2">
      {label && <Label>{label}</Label>}
      <div className="flex flex-wrap gap-1">
        {presets.map((preset) => (
          <button
            className={cn(
              "rounded-md border px-2 py-1 text-xs transition-colors",
              value === preset.value
                ? "border-primary bg-primary text-primary-foreground"
                : "border-input bg-background hover:bg-accent"
            )}
            key={preset.value}
            onClick={() => {
              onChange(preset.value);
              setShowCustom(false);
            }}
            type="button"
          >
            {preset.label}
          </button>
        ))}
        {allowCustom && (
          <button
            className={cn(
              "rounded-md border px-2 py-1 text-xs transition-colors",
              showCustom
                ? "border-primary bg-primary text-primary-foreground"
                : "border-input bg-background hover:bg-accent"
            )}
            onClick={() => setShowCustom(true)}
            type="button"
          >
            Custom
          </button>
        )}
      </div>
      {showCustom && allowCustom && (
        <Input
          className="mt-2"
          onChange={(e) => onChange(e.target.value)}
          placeholder="e.g. 16px or 1rem"
          value={value}
        />
      )}
    </div>
  );
}

// Common presets for email templates
export const paddingPresets = [
  { label: "None", value: "0" },
  { label: "XS", value: "4px" },
  { label: "SM", value: "8px" },
  { label: "MD", value: "12px" },
  { label: "LG", value: "16px" },
  { label: "XL", value: "24px" },
  { label: "2XL", value: "32px" },
  { label: "3XL", value: "48px" },
];

export const borderRadiusPresets = [
  { label: "None", value: "0" },
  { label: "SM", value: "2px" },
  { label: "MD", value: "4px" },
  { label: "LG", value: "6px" },
  { label: "XL", value: "8px" },
  { label: "2XL", value: "12px" },
  { label: "Full", value: "9999px" },
];

export const fontSizePresets = [
  { label: "XS", value: "12px" },
  { label: "SM", value: "14px" },
  { label: "Base", value: "16px" },
  { label: "LG", value: "18px" },
  { label: "XL", value: "20px" },
  { label: "2XL", value: "24px" },
];

export const fontWeightPresets = [
  { label: "Normal", value: "400" },
  { label: "Medium", value: "500" },
  { label: "Semibold", value: "600" },
  { label: "Bold", value: "700" },
];

export const lineHeightPresets = [
  { label: "Tight", value: "1.25" },
  { label: "Snug", value: "1.375" },
  { label: "Normal", value: "1.5" },
  { label: "Relaxed", value: "1.625" },
  { label: "Loose", value: "2" },
];

export const gapPresets = [
  { label: "None", value: "0" },
  { label: "XS", value: "4px" },
  { label: "SM", value: "8px" },
  { label: "MD", value: "12px" },
  { label: "LG", value: "16px" },
  { label: "XL", value: "24px" },
];
