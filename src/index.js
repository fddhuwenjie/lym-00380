import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { graphql, subscribe } from './graphql/index.js';
import { parse } from './graphql/parser.js';
import { getVariableValues, validateVariableValues, GraphQLError } from './graphql/values.js';
import SubscriptionServer from './server/graphqlWs.js';
import schema from './schema/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = createServer(app);
const PORT = process.env.PORT || 4000;

app.use(express.json({ limit: '1mb' }));

app.get('/', (req, res) => {
  const playgroundPath = path.join(__dirname, 'server', 'playground.html');
  fs.readFile(playgroundPath, 'utf8', (err, content) => {
    if (err) {
      res.status(500).send('Error loading playground');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.send(content);
  });
});

app.post('/graphql', async (req, res) => {
  try {
    const { query, variables, operationName } = req.body;

    if (!query) {
      return res.status(400).json({
        errors: [{ message: 'Query is required' }],
      });
    }

    let document;
    try {
      document = parse(query);
    } catch (error) {
      return res.status(400).json({
        errors: [{
          message: error.message,
          path: [],
          extensions: { code: 'SYNTAX_ERROR' },
        }],
        data: null,
      });
    }

    let operation;
    const fragments = {};

    for (const def of document.definitions) {
      if (def.kind === 'OperationDefinition') {
        if (!operationName) {
          if (operation) {
            return res.status(400).json({
              errors: [{ message: 'Must provide operation name if query contains multiple operations.' }],
            });
          }
          operation = def;
        } else if (def.name && def.name.value === operationName) {
          operation = def;
        }
      } else if (def.kind === 'FragmentDefinition') {
        fragments[def.name.value] = def;
      }
    }

    if (!operation) {
      return res.status(400).json({
        errors: [{ message: operationName ? `Unknown operation "${operationName}".` : 'No operation found.' }],
      });
    }

    let coercedVariableValues;
    try {
      coercedVariableValues = getVariableValues(schema, operation, variables || {});
    } catch (error) {
      return res.status(400).json({
        errors: [{
          message: error.message,
          path: error.path,
          extensions: error.extensions,
        }],
        data: null,
      });
    }

    const validationErrors = validateVariableValues(schema, operation, coercedVariableValues);
    if (validationErrors.length > 0) {
      return res.status(400).json({
        errors: validationErrors.map(e => ({
          message: e.message,
          path: e.path,
          extensions: e.extensions,
        })),
        data: null,
      });
    }

    const contextValue = {
      req,
      res,
    };

    const result = await graphql({
      schema,
      source: query,
      rootValue: {},
      contextValue,
      variableValues: coercedVariableValues,
      operationName,
    });

    res.json(result);
  } catch (error) {
    console.error('Unexpected error:', error);
    res.status(500).json({
      errors: [{
        message: error.message || 'Internal server error',
        path: [],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      }],
      data: null,
    });
  }
});

const wss = new WebSocketServer({
  server,
  path: '/graphql',
});

const subscriptionServer = new SubscriptionServer({
  schema,
  rootValue: {},
  context: async ({ request, socket }) => ({
    request,
    socket,
  }),
});

wss.on('connection', (socket, request) => {
  const protocol = request.headers['sec-websocket-protocol'];
  
  if (protocol !== 'graphql-transport-ws') {
    socket.close(1002, 'Protocol not supported');
    return;
  }

  subscriptionServer.handleConnection(socket, request);
});

server.listen(PORT, () => {
  console.log(`
  🚀 GraphQL Server is running!
  
  HTTP Endpoint:  http://localhost:${PORT}/graphql
  Playground:     http://localhost:${PORT}/
  WebSocket:      ws://localhost:${PORT}/graphql

  Sample Queries:
  
  # Get user with posts
  query {
    user(id: "1") {
      name
      posts {
        title
        content
      }
    }
  }

  # Create a new post
  mutation {
    createPost(input: { title: "Hello", content: "World", authorId: "1" }) {
      id
      title
    }
  }

  # Subscribe to new posts
  subscription {
    newPost {
      id
      title
      author {
        name
      }
    }
  }

  # Introspection query
  query {
    __schema {
      types {
        name
        kind
      }
    }
  }
  `);
});
