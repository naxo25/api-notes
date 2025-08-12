import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import cors from 'cors';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(express.json());

// Configuración de CORS
app.use(
  cors({
    origin:
      process.env.NODE_ENV === 'production'
        ? ['https://tu-frontend-url.vercel.app'] // Cambia por tu URL real
        : ['http://localhost:3000', 'http://localhost:3001'],
    credentials: true,
  })
);

const server = createServer(app);
const wss = new WebSocketServer({
  server,
  clientTracking: true,
  perMessageDeflate: false,
});

// Almacenamiento en memoria
const sessions = new Map(); // sessionId -> { notes: [], participants: [], owner: userId }
const userSessions = new Map(); // userId -> sessionId
const wsClients = new Map(); // ws -> { userId, sessionId, name }

// Función para obtener o crear sesión
const getOrCreateSession = sessionId => {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      notes: [
        {
          id: 'seg-1',
          text: 'Welcome to the collaborative editor. Start typing to see real-time updates!',
          editedBy: null,
          hasConflict: false,
          comments: [],
          timestamp: new Date().toISOString(),
        },
      ],
      participants: [],
      owner: null,
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    });
  }
  return sessions.get(sessionId);
};

// Función para actualizar participantes de una sesión
const updateSessionParticipants = sessionId => {
  const session = sessions.get(sessionId);
  if (!session) return;

  // Obtener participantes activos
  const activeParticipants = [];
  for (const [ws, client] of wsClients.entries()) {
    if (client.sessionId === sessionId && ws.readyState === 1) {
      activeParticipants.push({
        id: client.userId,
        name: client.name,
        isActive: true,
        isTyping: client.isTyping || false,
        role: client.userId === session.owner ? 'Owner' : 'Editor',
        color:
          client.color || `hsl(${Math.abs(client.userId.charCodeAt(0) * 137.5) % 360}, 70%, 50%)`,
      });
    }
  }

  session.participants = activeParticipants;
  session.lastActivity = new Date().toISOString();

  // Enviar lista actualizada a todos los participantes
  broadcastToSession(sessionId, {
    type: 'participants',
    users: activeParticipants,
  });
};

// Función para enviar mensaje a toda una sesión
const broadcastToSession = (sessionId, message, excludeWs = null) => {
  for (const [ws, client] of wsClients.entries()) {
    if (client.sessionId === sessionId && ws !== excludeWs && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(message));
      } catch (error) {
        console.error('Error enviando mensaje a cliente:', error);
      }
    }
  }
};

// Función de limpieza de sesiones inactivas (cada 1 hora)
const cleanupSessions = () => {
  const now = new Date();
  for (const [sessionId, session] of sessions.entries()) {
    const lastActivity = new Date(session.lastActivity);
    const hoursDiff = (now - lastActivity) / (1000 * 60 * 60);

    if (hoursDiff > 1 && session.participants.length === 0) {
      sessions.delete(sessionId);
      console.log(`Sesión ${sessionId} limpiada por inactividad`);
    }
  }
};

// Limpiar cada hora
setInterval(cleanupSessions, 60 * 60 * 1000);

wss.on('connection', (ws, req) => {
  console.log(`Nueva conexión WebSocket desde ${req.socket.remoteAddress}`);

  // Configurar heartbeat
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', data => {
    try {
      const message = JSON.parse(data.toString());
      const client = wsClients.get(ws);

      switch (message.type) {
        case 'join': {
          const { sessionId, userId, name } = message;

          if (!sessionId || !userId || !name) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'Faltan datos requeridos para unirse',
              })
            );
            return;
          }

          const session = getOrCreateSession(sessionId);

          // Establecer owner si es el primero
          if (!session.owner) {
            session.owner = userId;
          }

          // Registrar cliente
          wsClients.set(ws, {
            userId,
            sessionId,
            name: name.substring(0, 50),
            isTyping: false,
            joinedAt: new Date().toISOString(),
          });

          userSessions.set(userId, sessionId);

          // Enviar estado inicial
          ws.send(
            JSON.stringify({
              type: 'notes',
              notes: session.notes,
            })
          );

          // Actualizar participantes
          updateSessionParticipants(sessionId);

          console.log(`Usuario ${name} (${userId}) se unió a sesión ${sessionId}`);
          break;
        }

        case 'update-note': {
          if (!client) return;

          const { notes } = message;
          const session = sessions.get(client.sessionId);

          if (!session || !Array.isArray(notes)) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'Sesión no válida o notas inválidas',
              })
            );
            return;
          }

          // Actualizar notas en la sesión
          session.notes = notes.map(note => ({
            ...note,
            text: (note.text || '').substring(0, 5000), // Limitar longitud
            timestamp: note.timestamp || new Date().toISOString(),
            editedBy: note.editedBy || client.userId,
          }));

          session.lastActivity = new Date().toISOString();

          // Enviar actualización a otros participantes
          broadcastToSession(
            client.sessionId,
            {
              type: 'notes',
              notes: session.notes,
              updatedBy: client.name,
            },
            ws
          );

          console.log(`Notas actualizadas en sesión ${client.sessionId} por ${client.name}`);
          break;
        }

        case 'request-notes': {
          if (!client) return;

          const session = sessions.get(client.sessionId);
          if (session) {
            ws.send(
              JSON.stringify({
                type: 'notes',
                notes: session.notes,
              })
            );
          }
          break;
        }

        case 'typing': {
          if (!client) return;

          client.isTyping = message.isTyping || false;
          updateSessionParticipants(client.sessionId);
          break;
        }

        case 'cursor': {
          if (!client) return;

          // Reenviar posición de cursor a otros participantes
          broadcastToSession(
            client.sessionId,
            {
              type: 'cursor',
              userId: client.userId,
              segmentId: message.segmentId,
              position: message.position,
            },
            ws
          );
          break;
        }

        default:
          console.log('Tipo de mensaje no reconocido:', message.type);
      }
    } catch (error) {
      console.error('Error procesando mensaje:', error);
      try {
        ws.send(
          JSON.stringify({
            type: 'error',
            message: 'Error procesando mensaje',
          })
        );
      } catch (sendError) {
        console.error('Error enviando mensaje de error:', sendError);
      }
    }
  });

  ws.on('close', (code, reason) => {
    const client = wsClients.get(ws);
    if (client) {
      console.log(`Cliente ${client.name} desconectado de sesión ${client.sessionId}`);

      // Limpiar registros
      wsClients.delete(ws);
      userSessions.delete(client.userId);

      // Actualizar participantes
      updateSessionParticipants(client.sessionId);
    }

    console.log(`Conexión WebSocket cerrada. Código: ${code}`);
  });

  ws.on('error', error => {
    console.error('Error de WebSocket:', error);
    const client = wsClients.get(ws);
    if (client) {
      wsClients.delete(ws);
      userSessions.delete(client.userId);
    }
  });
});

// Heartbeat para detectar conexiones muertas
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) {
      const client = wsClients.get(ws);
      if (client) {
        wsClients.delete(ws);
        userSessions.delete(client.userId);
      }
      ws.terminate();
      return;
    }

    ws.isAlive = false;
    try {
      ws.ping();
    } catch (error) {
      console.error('Error enviando ping:', error);
    }
  });
}, 30000);

// Limpiar intervalo al cerrar servidor
wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

// Rutas HTTP
app.get('/', (req, res) => {
  res.json({
    message: 'Servidor de editor colaborativo',
    status: 'activo',
    sesiones_activas: sessions.size,
    clientes_conectados: wsClients.size,
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    sessions: sessions.size,
    clients: wsClients.size,
  });
});

app.get('/api/sessions', (req, res) => {
  const sessionList = [];
  for (const [sessionId, session] of sessions.entries()) {
    sessionList.push({
      id: sessionId,
      participantCount: session.participants.length,
      owner: session.participants.find(p => p.id === session.owner)?.name || 'Unknown',
      createdAt: session.createdAt,
      lastActivity: session.lastActivity,
    });
  }

  res.json({
    sessions: sessionList,
    total: sessionList.length,
  });
});

app.get('/api/sessions/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ error: 'Sesión no encontrada' });
  }

  res.json({
    id: sessionId,
    participants: session.participants,
    noteCount: session.notes.length,
    createdAt: session.createdAt,
    lastActivity: session.lastActivity,
    owner: session.participants.find(p => p.id === session.owner)?.name || 'Unknown',
  });
});

// Crear nueva sesión
app.post('/api/sessions', (req, res) => {
  const sessionId = uuidv4();
  getOrCreateSession(sessionId);

  res.json({
    sessionId,
    joinUrl: `${req.protocol}://${req.get('host')}/session/${sessionId}`,
  });
});

// Manejo de errores del servidor
server.on('error', error => {
  console.error('Error del servidor:', error);
});

// Configuración del puerto
const PORT = process.env.PORT || 3000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Servidor ejecutándose en puerto ${PORT}`);
  console.log(`📡 WebSocket disponible en ws://localhost:${PORT}`);
  console.log(`🌐 HTTP disponible en http://localhost:${PORT}`);
  console.log(`📝 Editor colaborativo disponible`);
});

// Manejo graceful de cierre
process.on('SIGTERM', () => {
  console.log('Cerrando servidor...');
  clearInterval(heartbeatInterval);
  server.close(() => {
    console.log('Servidor cerrado');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('Cerrando servidor...');
  clearInterval(heartbeatInterval);
  server.close(() => {
    console.log('Servidor cerrado');
    process.exit(0);
  });
});
