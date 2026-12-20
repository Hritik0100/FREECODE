import { useState } from 'react'
import { ToolType } from '../types'

interface ToolbarProps {
  tool: ToolType
  onToolChange: (tool: ToolType) => void
}

const TOOLS: { id: ToolType; label: string; shortcut: string }[] = [
  { id: 'selection', label: 'Selection', shortcut: 'V' },
  { id: 'hand', label: 'Hand', shortcut: 'H' },
  { id: 'rectangle', label: 'Rectangle', shortcut: 'R' },
  { id: 'diamond', label: 'Diamond', shortcut: 'D' },
  { id: 'ellipse', label: 'Ellipse', shortcut: 'O' },
  { id: 'arrow', label: 'Arrow', shortcut: 'A' },
  { id: 'line', label: 'Line', shortcut: 'L' },
  { id: 'draw', label: 'Draw', shortcut: 'P' },
  { id: 'text', label: 'Text', shortcut: 'T' },
  { id: 'image', label: 'Image', shortcut: 'N' },
  { id: 'eraser', label: 'Eraser', shortcut: 'E' },
]

export default function Toolbar({ tool, onToolChange }: ToolbarProps) {
  return (
    <div className="flex items-center gap-1 px-2 py-1 bg-gray-50 border-b border-gray-200">
      <button
        className="w-8 h-8 rounded-md flex items-center justify-center hover:bg-gray-200 transition"
        title="Lock canvas"
      >
        <svg className="w-5 h-5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </button>
      <div className="flex gap-1">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            onClick={() => onToolChange(t.id)}
            className={`w-8 h-8 rounded-md flex items-center justify-center transition ${
              tool === t.id ? 'bg-indigo-100 text-indigo-600 ring-2 ring-indigo-500' : 'hover:bg-gray-200 text-gray-600'
            }`}
            title={`${t.label} (${t.shortcut})`}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              {t.id === 'selection' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3h18v18H3z" />
              )}
              {t.id === 'hand' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
              )}
              {t.id === 'rectangle' && (
                <rect x="3" y="3" width="18" height="18" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} rx="2" />
              )}
              {t.id === 'diamond' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 2L2 7l10 5 10-5-10-5z" />
              )}
              {t.id === 'ellipse' && (
                <ellipse cx="12" cy="12" rx="9" ry="6" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
              )}
              {t.id === 'arrow' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 12h14M12 5l7 7-7 7" />
              )}
              {t.id === 'line' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 12h14" />
              )}
              {t.id === 'draw' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              )}
              {t.id === 'text' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.586l1.394-1.394a2 2 0 112.828-2.828z" />
              )}
              {t.id === 'image' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              )}
              {t.id === 'eraser' && (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v2a2 2 0 01-2 2H5a2 2 0 01-2-2v-2a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
              )}
            </svg>
          </button>
        ))}
      </div>
      <div className="flex-1" />
      <button className="w-8 h-8 rounded-md flex items-center justify-center hover:bg-gray-200 transition">
        <svg className="w-5 h-5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z" />
        </svg>
      </button>
    </div>
  )
}
