export type ToolType =
  | 'selection'
  | 'hand'
  | 'rectangle'
  | 'diamond'
  | 'ellipse'
  | 'arrow'
  | 'line'
  | 'draw'
  | 'text'
  | 'image'
  | 'eraser'

export interface Point {
  x: number
  y: number
}

export interface BaseElement {
  id: string
  type: ToolType
  x: number
  y: number
  width: number
  height: number
  strokeColor: string
  backgroundColor: string
  strokeWidth: number
  opacity: number
  angle: number
}

export interface ShapeElement extends BaseElement {
  type: 'rectangle' | 'diamond' | 'ellipse'
}

export interface LinearElement extends BaseElement {
  type: 'line' | 'arrow' | 'draw'
  points: Point[]
}

export interface TextElement extends BaseElement {
  type: 'text'
  text: string
  fontSize: number
}

export type Element = ShapeElement | LinearElement | TextElement

export interface AppState {
  elements: Element[]
  selectedIds: string[]
  tool: ToolType
  zoom: number
  scrollX: number
  scrollY: number
  strokeColor: string
  backgroundColor: string
  strokeWidth: number
  opacity: number
  fontSize: number
}
