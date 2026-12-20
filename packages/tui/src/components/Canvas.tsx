import { useRef, useState, useCallback, useEffect } from 'react'
import { Element, Point } from '../types'

interface CanvasProps {
  elements: Element[]
  onElementAdd: (element: Element) => void
  onElementUpdate: (id: string, updates: Partial<Element>) => void
  onElementDelete: (id: string) => void
  zoom: number
  scrollX: number
  scrollY: number
}

export default function Canvas({
  elements,
  onElementAdd,
  onElementUpdate,
  onElementDelete,
  zoom,
  scrollX,
  scrollY,
}: CanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [isDrawing, setIsDrawing] = useState(false)
  const [currentElement, setCurrentElement] = useState<Element | null>(null)
  const [startPoint, setStartPoint] = useState<Point | null>(null)

  const getSvgPoint = useCallback(
    (clientX: number, clientY: number): Point => {
      const svg = svgRef.current
      if (!svg) return { x: 0, y: 0 }
      const pt = svg.createSVGPoint()
      pt.x = clientX
      pt.y = clientY
      const svgP = pt.matrixTransform(svg.getScreenCTM()!.inverse())
      return { x: svgP.x, y: svgP.y }
    },
    []
  )

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const point = getSvgPoint(e.clientX, e.clientY)
      setIsDrawing(true)
      setStartPoint(point)
    },
    [getSvgPoint]
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDrawing || !startPoint) return
      const point = getSvgPoint(e.clientX, e.clientY)
      // Drawing logic would go here
    },
    [isDrawing, startPoint, getSvgPoint]
  )

  const handleMouseUp = useCallback(() => {
    if (currentElement) {
      onElementAdd(currentElement)
      setCurrentElement(null)
    }
    setIsDrawing(false)
    setStartPoint(null)
  }, [currentElement, onElementAdd])

  return (
    <svg
      ref={svgRef}
      className="w-full h-full bg-white cursor-crosshair"
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseUp}
    >
      <defs>
        <marker
          id="arrowhead"
          markerWidth="10"
          markerHeight="7"
          refX="0"
          refY="3.5"
          orient="auto"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill="currentColor" />
        </marker>
      </defs>
      {elements.map((el) => (
        <g key={el.id} transform={`translate(${el.x}, ${el.y}) rotate(${el.angle})`}>
          {el.type === 'rectangle' && (
            <rect
              width={el.width}
              height={el.height}
              stroke={el.strokeColor}
              fill={el.backgroundColor}
              strokeWidth={el.strokeWidth}
              opacity={el.opacity}
              rx={4}
            />
          )}
          {el.type === 'ellipse' && (
            <ellipse
              cx={el.width / 2}
              cy={el.height / 2}
              rx={el.width / 2}
              ry={el.height / 2}
              stroke={el.strokeColor}
              fill={el.backgroundColor}
              strokeWidth={el.strokeWidth}
              opacity={el.opacity}
            />
          )}
          {el.type === 'diamond' && (
            <polygon
              points={`${el.width / 2},0 ${el.width},${el.height / 2} ${el.width / 2},${el.height} 0,${el.height / 2}`}
              stroke={el.strokeColor}
              fill={el.backgroundColor}
              strokeWidth={el.strokeWidth}
              opacity={el.opacity}
            />
          )}
          {(el.type === 'line' || el.type === 'arrow' || el.type === 'draw') && (
            <polyline
              points={el.points.map((p) => `${p.x},${p.y}`).join(' ')}
              stroke={el.strokeColor}
              fill="none"
              strokeWidth={el.strokeWidth}
              opacity={el.opacity}
              strokeLinecap="round"
              strokeLinejoin="round"
              markerEnd={el.type === 'arrow' ? 'url(#arrowhead)' : undefined}
            />
          )}
          {el.type === 'text' && (
            <text
              x={el.width / 2}
              y={el.height / 2}
              fill={el.strokeColor}
              fontSize={el.fontSize}
              textAnchor="middle"
              dominantBaseline="middle"
              opacity={el.opacity}
            >
              {el.text}
            </text>
          )}
        </g>
      ))}
    </svg>
  )
}
