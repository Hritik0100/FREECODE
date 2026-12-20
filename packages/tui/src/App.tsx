import { useState, useRef } from 'react'
import Canvas from './components/Canvas'
import Toolbar from './components/Toolbar'
import WelcomeScreen from './components/WelcomeScreen'
import { AppState, Element } from './types'

export default function App() {
  const [state, setState] = useState<AppState>({
    elements: [],
    selectedIds: [],
    tool: 'selection',
    zoom: 1,
    scrollX: 0,
    scrollY: 0,
    strokeColor: '#000',
    backgroundColor: '#fff',
    strokeWidth: 2,
    opacity: 1,
    fontSize: 16,
  })

  const svgRef = useRef<SVGSVGElement>(null)

  const handleToolChange = (tool: string) => {
    setState(prev => ({ ...prev, tool }))
  }

  const handleElementAdd = (element: Element) => {
    setState(prev => ({
      ...prev,
      elements: [...prev.elements, element],
    }))
  }

  const handleElementUpdate = (id: string, updates: Partial<Element>) => {
    setState(prev => ({
      ...prev,
      elements: prev.elements.map(el => 
        el.id === id ? { ...el, ...updates } : el
      ),
    }))
  }

  const handleElementDelete = (id: string) => {
    setState(prev => ({
      ...prev,
      elements: prev.elements.filter(el => el.id !== id),
      selectedIds: prev.selectedIds.filter(sid => sid !== id),
    }))
  }

  const handleZoom = (e: React.MouseEvent) => {
    e.preventDefault()
    const delta = e.deltaY > 0 ? 0.9 : 1.1
    const newZoom = Math.max(0.1, Math.min(5, state.zoom * delta))
    setState(prev => ({ ...prev, zoom: newZoom }))
  }

  const handleScroll = (e: React.UIEvent) => {
    setState(prev => ({ ...prev, scrollX: prev.scrollX + e.deltaX, scrollY: prev.scrollY + e.deltaY }))
  }

  const handleSelect = (id: string) => {
    setState(prev => ({
      ...prev,
      selectedIds: prev.selectedIds.includes(id) 
        ? prev.selectedIds.filter(sid => sid !== id) 
        : [...prev.selectedIds, id],
    }))
  }

  const handleCanvasClick = (e: React.MouseEvent) => {
    if (state.selectedIds.length > 0) {
      handleElementDelete(state.selectedIds[0])
    }
  }

  return (
    <div className="bg-white min-h-screen">
      <div className="flex flex-col min-h-screen">
        <div className="flex-1 border-b border-gray-200">
          <Toolbar tool={state.tool} onToolChange={handleToolChange} />
        </div>
        <div className="flex-1 relative">
          <Canvas
            elements={state.elements}
            onElementAdd={handleElementAdd}
            onElementUpdate={handleElementUpdate}
            onElementDelete={handleElementDelete}
            zoom={state.zoom}
            scrollX={state.scrollX}
            scrollY={state.scrollY}
            ref={svgRef}
          />
          <div className="absolute inset-0 pointer-events-none" />
        </div>
        <div className="flex justify-between p-4">
          <button
            onClick={() => setState({ ...state, selectedIds: [] })}
            className="px-2 py-1 bg-gray-100 text-gray-700 rounded hover:bg-gray-200"
          >
            Clear Selection
          </button>
          <button
            onClick={() => setState({ ...state, selectedIds: [] })}
            className="px-2 py-1 bg-gray-100 text-gray-700 rounded hover:bg-gray-200"
          >
            Deselect All
          </button>
        </div>
      </div>
      <WelcomeScreen />
    </div>
  )
}