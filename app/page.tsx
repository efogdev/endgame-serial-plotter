"use client"

import { useState, useRef, useEffect } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from "recharts"
import { Usb, Trash2, Maximize2, Minimize2 } from "lucide-react"

// Web Serial API type declarations
declare global {
  interface Navigator {
    serial: Serial
  }
  
  interface Serial {
    requestPort(options?: SerialPortRequestOptions): Promise<SerialPort>
    getPorts(): Promise<SerialPort[]>
  }
  
  interface SerialPortRequestOptions {
    filters?: SerialPortFilter[]
  }
  
  interface SerialPortFilter {
    usbVendorId?: number
    usbProductId?: number
  }
  
  interface SerialPort {
    readable: ReadableStream<Uint8Array> | null
    writable: WritableStream<Uint8Array> | null
    open(options: SerialOptions): Promise<void>
    close(): Promise<void>
  }
  
  interface SerialOptions {
    baudRate: number
    dataBits?: number
    stopBits?: number
    parity?: 'none' | 'even' | 'odd'
    bufferSize?: number
    flowControl?: 'none' | 'hardware'
  }
}

interface DataPoint {
  timestamp: number
  [key: string]: number | undefined // Allow dynamic properties
}

export default function SerialPlotter() {
  const [isConnected, setIsConnected] = useState(false)
  const [data, setData] = useState<DataPoint[]>([])
  const [logs, setLogs] = useState<string[]>([])
  const [status, setStatus] = useState("Not connected")
  const [detectedVariables, setDetectedVariables] = useState<Set<string>>(new Set())
  const [isFullscreen, setIsFullscreen] = useState(false)
  const portRef = useRef<SerialPort | null>(null)
  const readerRef = useRef<ReadableStreamDefaultReader<string> | null>(null)
  const bufferRef = useRef<string>("")
  const logContainerRef = useRef<HTMLDivElement>(null)
  const graphContainerRef = useRef<HTMLDivElement>(null)
  
  // Batch processing refs
  const batchBufferRef = useRef<string[]>([])
  const batchTimerRef = useRef<NodeJS.Timeout | null>(null)
  const processingRef = useRef<boolean>(false)

  // Color palette for dynamic variables
  const colorPalette = [
    "#3b82f6", "#06b6d4", "#ef4444", "#f97316", "#22c55e", 
    "#8b5cf6", "#ec4899", "#f59e0b", "#10b981", "#6366f1",
    "#84cc16", "#f43f5e", "#06b6d4", "#8b5cf6", "#f97316"
  ]

  const parseLogLine = (line: string): DataPoint | null => {
    // Look for timestamp pattern first
    const timestampMatch = line.match(/timestamp:\s*(\d+)/)
    if (!timestampMatch) {
      return null
    }

    const timestamp = Number.parseInt(timestampMatch[1])
    const dataPoint: DataPoint = { timestamp }

    // Extract everything after timestamp for variable parsing
    const afterTimestamp = line.substring(timestampMatch.index! + timestampMatch[0].length)

    // Parse key=value pairs (e.g., x1=10 y1=20 x2=30 y2=40 x=50 y=60)
    const keyValueMatches = afterTimestamp.matchAll(/(\w+)=(-?\d+)/g)
    for (const match of keyValueMatches) {
      const [, key, value] = match
      dataPoint[key] = Number.parseInt(value)
    }

    // Backward compatibility: Parse old twist data format
    // Pattern: twist data: (-13, 2) (6, 13)
    const oldTwistDataMatch = afterTimestamp.match(
      /twist data:\s*\((-?\d+),\s*(-?\d+)\)\s*\((-?\d+),\s*(-?\d+)\)/
    )
    if (oldTwistDataMatch) {
      dataPoint.x1 = Number.parseInt(oldTwistDataMatch[1])
      dataPoint.y1 = Number.parseInt(oldTwistDataMatch[2])
      dataPoint.x2 = Number.parseInt(oldTwistDataMatch[3])
      dataPoint.y2 = Number.parseInt(oldTwistDataMatch[4])
    }

    // Backward compatibility: Parse old twist result format
    // Pattern: twist result: 11
    const oldTwistResultMatch = afterTimestamp.match(/twist result:\s*(-?\d+)/)
    if (oldTwistResultMatch) {
      dataPoint.result = Number.parseInt(oldTwistResultMatch[1])
    }

    // Only return if we found some data beyond just timestamp
    const hasData = Object.keys(dataPoint).length > 1
    return hasData ? dataPoint : null
  }

  const processBatch = () => {
    if (processingRef.current || batchBufferRef.current.length === 0) {
      return
    }

    processingRef.current = true
    
    // Process all accumulated lines in this batch
    const linesToProcess = [...batchBufferRef.current]
    batchBufferRef.current = []

    const newDataPoints: DataPoint[] = []
    const newLogLines: string[] = []

    for (const line of linesToProcess) {
      if (line.trim()) {
        // Add to log display
        newLogLines.push(line)
        
        // Try to parse for data points
        const parsed = parseLogLine(line)
        if (parsed) {
          newDataPoints.push(parsed)
        }
      }
    }

    // Batch update logs
    if (newLogLines.length > 0) {
      setLogs((prev) => [...prev, ...newLogLines].slice(-100)) // Keep last 100 log lines
    }

    // Batch update data points
    if (newDataPoints.length > 0) {
      setData((prev) => {
        // Merge data points with the same timestamp
        const merged = [...prev]

        for (const newPoint of newDataPoints) {
          const existingIndex = merged.findIndex((p) => p.timestamp === newPoint.timestamp)
          if (existingIndex >= 0) {
            merged[existingIndex] = { ...merged[existingIndex], ...newPoint }
          } else {
            merged.push(newPoint)
          }
        }

        // Sort by timestamp and keep last 500 points
        return merged.sort((a, b) => a.timestamp - b.timestamp).slice(-500)
      })

      // Update detected variables
      setDetectedVariables((prev) => {
        const newVariables = new Set(prev)
        for (const point of newDataPoints) {
          Object.keys(point).forEach((key) => {
            if (key !== 'timestamp' && point[key] !== undefined) {
              newVariables.add(key)
            }
          })
        }
        return newVariables
      })
    }

    processingRef.current = false
  }

  const processData = (text: string) => {
    bufferRef.current += text
    const lines = bufferRef.current.split("\n")

    // Keep the last incomplete line in the buffer
    bufferRef.current = lines.pop() || ""

    // Add complete lines to batch buffer instead of processing immediately
    for (const line of lines) {
      if (line.trim()) {
        batchBufferRef.current.push(line)
      }
    }

    // Clear any existing timer and set a new one for batch processing
    if (batchTimerRef.current) {
      clearTimeout(batchTimerRef.current)
    }

    // Process batch after a short delay (50ms) to allow accumulation
    // or immediately if buffer gets too large (>50 lines)
    if (batchBufferRef.current.length > 50) {
      processBatch()
    } else {
      batchTimerRef.current = setTimeout(processBatch, 50)
    }
  }

  const connectToSerial = async () => {
    try {
      // Request a port and open a connection
      const port = await navigator.serial.requestPort()
      await port.open({ baudRate: 115200 })

      portRef.current = port
      setIsConnected(true)
      setStatus("Connected - Reading data...")

      // Read data from the serial port
      const textDecoder = new TextDecoderStream()
      const readableStreamClosed = port.readable?.pipeTo(textDecoder.writable as any)
      const reader = textDecoder.readable.getReader()
      readerRef.current = reader

      // Read loop
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) {
            break
          }
          processData(value)
        }
      } catch (error) {
        console.error("Read error:", error)
        setStatus("Error reading data")
      }
    } catch (error) {
      console.error("Connection error:", error)
      setStatus("Failed to connect")
    }
  }

  const cleanupBatchProcessing = () => {
    // Clear any pending batch timer
    if (batchTimerRef.current) {
      clearTimeout(batchTimerRef.current)
      batchTimerRef.current = null
    }
    
    // Process any remaining data in batch buffer before clearing
    if (batchBufferRef.current.length > 0) {
      processBatch()
    }
    
    // Clear batch buffer
    batchBufferRef.current = []
    processingRef.current = false
  }

  const disconnect = async () => {
    try {
      // Clean up batch processing first
      cleanupBatchProcessing()
      
      if (readerRef.current) {
        await readerRef.current.cancel()
        readerRef.current = null
      }
      if (portRef.current) {
        await portRef.current.close()
        portRef.current = null
      }
      setIsConnected(false)
      setStatus("Disconnected")
    } catch (error) {
      console.error("Disconnect error:", error)
    }
  }

  const clearData = () => {
    setData([])
    setLogs([])
    setDetectedVariables(new Set())
    bufferRef.current = ""
    
    // Clear batch buffers as well
    cleanupBatchProcessing()
  }

  const toggleFullscreen = async () => {
    if (!graphContainerRef.current) return

    if (!isFullscreen) {
      try {
        await graphContainerRef.current.requestFullscreen()
        setIsFullscreen(true)
      } catch (error) {
        console.error("Error attempting to enable fullscreen:", error)
      }
    } else {
      try {
        await document.exitFullscreen()
        setIsFullscreen(false)
      } catch (error) {
        console.error("Error attempting to exit fullscreen:", error)
      }
    }
  }

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement)
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
    }
  }, [])

  useEffect(() => {
    return () => {
      disconnect()
    }
  }, [])

  return (
    <div className="min-h-screen bg-background p-4 md:p-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold">Serial Port Data Plotter</h1>
            <p className="text-muted-foreground mt-1">Connect to a serial port and visualize twist data in real-time</p>
          </div>
          <div className="flex gap-2">
            <Button onClick={clearData} variant="outline" disabled={data.length === 0}>
              <Trash2 className="mr-2 h-4 w-4" />
              Clear Data
            </Button>
            {!isConnected ? (
              <Button onClick={connectToSerial}>
                <Usb className="mr-2 h-4 w-4" />
                Connect to Serial Port
              </Button>
            ) : (
              <Button onClick={disconnect} variant="destructive">
                Disconnect
              </Button>
            )}
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Connection Status</CardTitle>
            <CardDescription>{status}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-sm text-muted-foreground">Data points collected: {data.length}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Data Visualization</CardTitle>
                <CardDescription>
                  Real-time plot of detected variables: {detectedVariables.size > 0 ? Array.from(detectedVariables).join(', ') : 'No variables detected yet'}
                </CardDescription>
              </div>
              <Button
                onClick={toggleFullscreen}
                variant="outline"
                size="sm"
                className="ml-4"
              >
                {isFullscreen ? (
                  <>
                    <Minimize2 className="mr-2 h-4 w-4" />
                    Exit Fullscreen
                  </>
                ) : (
                  <>
                    <Maximize2 className="mr-2 h-4 w-4" />
                    Fullscreen
                  </>
                )}
              </Button>
            </div>
          </CardHeader>
          <CardContent ref={graphContainerRef} className={isFullscreen ? "fixed inset-0 z-50 bg-background p-8" : ""}>
            <ResponsiveContainer width="100%" height={isFullscreen ? window.innerHeight - 200 : 500}>
              <LineChart 
                data={data}
                margin={{ top: 20, right: 30, left: 20, bottom: 60 }}
              >
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis 
                  dataKey="timestamp" 
                  label={{ value: "Timestamp (ms)", position: "insideBottom", offset: -10 }}
                  type="number"
                  scale="linear"
                  domain={['dataMin', 'dataMax']}
                  tickCount={8}
                />
                <YAxis 
                  label={{ value: "Value", angle: -90, position: "insideLeft" }}
                  domain={['dataMin - 10', 'dataMax + 10']}
                  tickCount={10}
                />
                <Tooltip 
                  labelFormatter={(value) => `Time: ${value}ms`}
                  formatter={(value, name) => [value, name]}
                />
                <Legend />
                {Array.from(detectedVariables).map((variable, index) => (
                  <Line
                    key={variable}
                    type="monotone"
                    dataKey={variable}
                    stroke={colorPalette[index % colorPalette.length]}
                    name={variable.toUpperCase()}
                    dot={false}
                    strokeWidth={2}
                    connectNulls
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Real-time Log Output</CardTitle>
            <CardDescription>Live serial data from the connected device</CardDescription>
          </CardHeader>
          <CardContent>
            <div 
              ref={logContainerRef}
              className="h-64 overflow-y-auto bg-gray-950 text-green-400 p-4 rounded-md font-mono text-sm border"
            >
              {logs.length === 0 ? (
                <div className="text-gray-500">No logs received yet. Connect to a serial port to see data.</div>
              ) : (
                logs.map((log, index) => (
                  <div key={index} className="whitespace-pre-wrap break-all">
                    {log}
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
