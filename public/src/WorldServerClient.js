/**
 * WorldServer WebSocket Client for OnlineLounge
 * The connection itself (auth, join, pings, reconnects) is DrawvidNet's;
 * this turns the world's messages into the events the game listens for.
 */
import DrawvidNet from "./drawvid-net.js";

// Configuration
const GAME_KEY = "onlinelounge";
const CONNECTION_TIMEOUT = 10000;

const WORLDSERVER_BASE_URL =
  process.env.WORLDSERVER_URL ||
  (typeof window !== "undefined" && window.WORLDSERVER_URL) ||
  "wss://world-lounge.drawvid.com";

export class WorldServerClient {
  constructor() {
    this.conn = null;
    this.connected = false;
    this.sessionID = null;
    this.jwt = null;
    this.username = null;
    this.listeners = new Map();
    this.lastItems = new Map(); // Track items to detect spawn/remove
    this.info = new Map(); // Each player's name, lookIndex and stats, sent only when they change
    this.ids = new Map(); // A player's number in snapshot rows -> their id
    this.rows = { p: new Map(), i: new Map(), b: new Map(), c: new Map() }; // The world as last sent
    this.ammo = 0;
    this.lastCoinCount = undefined;
    this.onProgress = null; // Progress callback
    this.onDetailedProgress = null; // Detailed progress callback
  }

  /**
   * Get server assignment — direct connection, no matchmaker
   */
  async getServerAssignment() {
    const isLocal =
      WORLDSERVER_BASE_URL.includes("localhost") ||
      WORLDSERVER_BASE_URL.includes("127.0.0.1");
    return {
      serverUrl: WORLDSERVER_BASE_URL,
      jwt: isLocal ? "local-dev-bypass" : "no-auth",
    };
  }

  /**
   * Connect to WorldServer
   * @param {string} username - Player username
   * @param {Function} onProgress - Optional callback(progress, message) for UI updates
   * @param {Function} onDetailedProgress - Optional callback(progressData) for detailed stage information
   */
  async connect(username, onProgress = null, onDetailedProgress = null) {
    // IMPORTANT: Store callbacks on instance FIRST before anything async happens
    this.onProgress = onProgress;
    this.onDetailedProgress = onDetailedProgress;

    this.username = username;

    const { serverUrl, jwt } = await this.getServerAssignment();
    this.jwt = jwt;
    this.sessionID = jwt;

    // Resolves on the first welcome; until then a lost connection, a full
    // lounge or the timeout gives up (a full drawvidverse keeps trying).
    return new Promise((resolve, reject) => {
      let welcomed = false;
      const fail = (error) => {
        if (welcomed) return;
        clearTimeout(timeout);
        this.conn.close();
        reject(error);
      };
      const timeout = setTimeout(
        () => fail(new Error("World server connection timeout")),
        CONNECTION_TIMEOUT,
      );

      this.conn = DrawvidNet.connect({
        url: serverUrl,
        name: username,
        v: 1,
        token: jwt,
        onWelcome: (welcome, again) => {
          welcomed = true;
          clearTimeout(timeout);
          this.handleWelcome(welcome, again);
          resolve(this.sessionID);
        },
        onMessage: (message) => this.handleMessage(message),
        onStatus: (status) => {
          this.connected = status === "online";
          this.emit("status", status);
          if (status === "offline") {
            fail(new Error("Could not reach the world server"));
            this.emit("disconnected");
          }
        },
        onOutdated: () => location.reload(),
        onFull: (kind) => {
          const text =
            kind === "game"
              ? "The lounge is full right now"
              : "The drawvidverse is full right now — trying again shortly";
          this.emit("full", kind, text);
          if (kind === "game") fail(Object.assign(new Error(text), { full: true }));
          else clearTimeout(timeout);
        },
      });
    });
  }

  /**
   * A welcome: the first, or again after a reconnect (as a new player, so
   * what was kept of the old one's world starts over).
   */
  handleWelcome(data, again) {
    this.sessionID = data.playerId;
    this.lastItems.clear();
    this.info.clear();
    this.ids.clear();
    for (const rows of Object.values(this.rows)) rows.clear();
    this.lastCoinCount = undefined;
    this.emit("welcome", data, again);
    if (again) {
      this.emit("resetItems");
      this.emit("rejoined", this.sessionID);
    }
  }

  /**
   * Send player input (movement)
   * Format: {t: "in", seq, mx, mz, yaw, jump}
   */
  sendInput(direction = 0, mx = undefined, mz = 0, yaw = 0, jump = false) {
    // Use direction as mx if mx not explicitly provided
    if (mx === undefined) {
      mx = direction;
    }

    this.inputSequence = (this.inputSequence || 0) + 1;
    const message = {
      t: "in",
      seq: this.inputSequence,
      mx: mx,
      mz: mz,
      yaw: yaw,
      jump: jump,
    };

    this.send(message);
  }

  /**
   * Send player action
   * @note Currently disabled - would require protocol extension
   */
  sendAction(action, payload = null) {
    // TODO: Implement when server protocol supports custom actions
  }

  /**
   * Send message to server
   */
  send(message) {
    if (this.conn) this.conn.send(message);
  }

  /**
   * Register event listener
   */
  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(callback);
  }

  /**
   * Register one-time listener
   */
  once(event, callback) {
    const wrappedCallback = (...args) => {
      callback(...args);
      this.off(event, wrappedCallback);
    };
    this.on(event, wrappedCallback);
  }

  /**
   * Unregister listener(s)
   * Can be called with just event name to remove all listeners, or with event + callback
   */
  off(event, callback) {
    if (!this.listeners.has(event)) return;

    // If no callback provided, remove all listeners for this event
    if (!callback) {
      this.listeners.delete(event);
      return;
    }

    // Otherwise remove just the specific callback
    const callbacks = this.listeners.get(event);
    const index = callbacks.indexOf(callback);
    if (index > -1) {
      callbacks.splice(index, 1);
    }
  }

  /**
   * Emit event to listeners
   */
  emit(event, ...args) {
    if (!this.listeners.has(event)) return;
    this.listeners.get(event).forEach((callback) => callback(...args));
  }

  /**
   * Handle incoming message
   */
  handleMessage(data) {
    try {
      // Server uses 't' field for message type, not 'type'
      const messageType = data.t || data.type;

      // Map server message types to game events
      switch (messageType) {
        case "s":
          // Snapshot message from worldserver -> convert format for DigitalPlanet
          const converted = {
            players: (data.p || []).map((p) => ({
              playerId: p.id,
              username: p.name,
              x: p.x,
              y: p.y,
              lookIndex: p.lookIndex || 0,
              currentArea: 1,
              item: null,
            })),
            bullets: [],
            coins: [],
            you: data.you,
            mobs: data.m || [],
          };
          this.emit("state", converted);
          this.emit("gameSnapshot", converted);
          break;

        case "gameSnapshot":
          // OnlineLounge game state from OnlineLoungeGameLogic: only rows that
          // changed, and what's gone, so keep the rest from the last ones
          for (const n of data.pg || []) {
            this.rows.p.delete(n);
            this.ids.delete(n);
          }
          for (const id of data.g || []) {
            this.rows.i.delete(id);
            this.rows.b.delete(id);
            this.rows.c.delete(id);
          }
          for (const list of ["p", "i", "b", "c"]) {
            for (const row of data[list] || []) this.rows[list].set(row[0], row);
          }
          if (data.a !== undefined) this.ammo = data.a;

          // Names, looks and stats come only when they change: keep the last of each
          const lookChanges = [];
          for (const broadcast of data.broadcasts || []) {
            if (broadcast.type !== "info") continue;
            for (const fields of broadcast.data) {
              const known = this.info.get(fields.id);
              if (
                known &&
                fields.lookIndex !== undefined &&
                fields.lookIndex !== known.lookIndex
              ) {
                lookChanges.push(fields);
              }
              this.info.set(fields.id, { ...known, ...fields });
              if (fields.n !== undefined) this.ids.set(fields.n, fields.id);
            }
          }
          const players = [...this.rows.p.values()].map(
            ([n, x, y, health, currentItem, currentArea, keys]) => ({
              id: this.ids.get(n),
              x,
              y,
              health,
              currentItem,
              currentArea,
              keys,
            }),
          );
          const present = new Set(players.map((p) => p.id));
          for (const id of this.info.keys()) {
            if (!present.has(id)) this.info.delete(id);
          }
          const infoOf = (p) => this.info.get(p.id) || {};

          // Find local player from the players array
          const localPlayer = players.find((p) => p.id === this.sessionID);
          const remotePlayersOL = players.filter(
            (p) => p.id !== this.sessionID,
          );

          const convertedOL = {
            players: remotePlayersOL.map((p) => ({
              playerId: p.id,
              username: infoOf(p).name,
              x: p.x,
              y: p.y,
              lookIndex: infoOf(p).lookIndex || 0,
              currentArea: p.currentArea || 1,
              item: p.currentItem || null,
              health: p.health,
              // Keys held (w=1 a=2 s=4 d=8) by Player.js Key: w=0, a=1, s=2, d=3
              currentInputs: {
                0: p.keys & 1 ? 1 : 0,
                1: p.keys & 2 ? 1 : 0,
                2: p.keys & 4 ? 1 : 0,
                3: p.keys & 8 ? 1 : 0,
              },
            })),
            // Direction: 0=w/up, 1=a/left, 2=s/down, 3=d/right
            bullets: [...this.rows.b.values()].map(
              ([id, x, y, direction, n]) => ({
                bulletId: id,
                x,
                y,
                direction,
                playerId: this.ids.get(n),
              }),
            ),
            coins: [...this.rows.c.values()].map(([id, x, y]) => ({
              itemId: id,
              x,
              y,
            })),
            you: localPlayer
              ? {
                  x: localPlayer.x,
                  y: localPlayer.y,
                  name: infoOf(localPlayer).name,
                  id: localPlayer.id,
                  lookIndex: infoOf(localPlayer).lookIndex || 0,
                  stats: infoOf(localPlayer).stats,
                  health: localPlayer.health,
                  bullets: this.ammo,
                  currentItem: localPlayer.currentItem,
                }
              : null,
            mobs: [],
          };

          this.emit("state", convertedOL);
          this.emit("gameSnapshot", convertedOL);

          for (const fields of lookChanges) {
            this.emit("playerAction", {
              playerId: fields.id,
              actions: { lookIndex: fields.lookIndex },
            });
          }

          // Process broadcasts from the server
          if (data.broadcasts && Array.isArray(data.broadcasts)) {
            for (const broadcast of data.broadcasts) {
              switch (broadcast.type) {
                case "feed":
                  this.emit("feed", broadcast.data);
                  break;
                case "chat":
                  // Chat message: {playerId, playerName, message}
                  this.emit("playerAction", {
                    playerId: broadcast.data.playerId,
                    actions: { message: broadcast.data.message },
                  });
                  break;
                case "playerAction":
                  // Player action: {playerId, actions: {...}}
                  this.emit("playerAction", {
                    playerId: broadcast.data.playerId,
                    actions: broadcast.data.actions,
                  });
                  break;
                case "treasureFound":
                  // Only to the digger: {buriedBy, coins}
                  this.emit("treasureFound", broadcast.data);
                  break;
              }
            }
          }

          // Process items - emit getItems for initial load, item events for changes
          const currentItems = [...this.rows.i.values()].map(
            ([id, x, y, itemType]) => ({ id, x, y, itemType }),
          );
          const currentItemIds = new Set(currentItems.map((i) => i.id));

          // Emit getItems with all current items on first snapshot or when reconnecting
          if (this.lastItems.size === 0 && currentItems.length > 0) {
            this.emit(
              "getItems",
              currentItems.map((item) => ({
                itemId: item.id,
                x: item.x,
                y: item.y,
                itemType: item.itemType,
              })),
            );
          } else {
            // Detect new items (spawned)
            for (const item of currentItems) {
              if (!this.lastItems.has(item.id)) {
                this.emit("item", {
                  spawn: {
                    itemId: item.id,
                    x: item.x,
                    y: item.y,
                    itemType: item.itemType,
                  },
                });
              }
            }

            // Detect removed items
            for (const [itemId] of this.lastItems) {
              if (!currentItemIds.has(itemId)) {
                this.emit("item", { remove: { itemId } });
              }
            }
          }

          // Update tracked items
          this.lastItems.clear();
          for (const item of currentItems) {
            this.lastItems.set(item.id, item);
          }

          // Emit individual updates for local player stats
          if (localPlayer) {
            this.emit("healthUpdate", localPlayer.health);
            this.emit("bulletUpdate", this.ammo);
            // Only emit coinUpdate when coins actually increase (to trigger sparkle)
            const stats = infoOf(localPlayer).stats;
            if (stats) {
              const newCoins = stats.coins;
              if (this.lastCoinCount === undefined) {
                this.lastCoinCount = newCoins;
              } else if (newCoins > this.lastCoinCount) {
                this.emit("coinUpdate", newCoins);
              }
              this.lastCoinCount = newCoins;
            }
          }
          break;

        case "bootstrapRequired":
          this.emit("bootstrapRequired", data);
          break;

        case "bootstrapData":
          this.emit("bootstrapData", data);
          break;

        case "chat":
          // Broadcast chat message
          this.emit("playerAction", {
            playerId: data.playerId,
            actions: { message: data.text },
          });
          break;

        case "b":
          // Bullet spawn
          this.emit("bulletUpdate", data);
          break;

        case "bh":
          // Bullet hit
          this.emit("bulletHit", data);
          break;

        case "gs":
          // Gun spawn broadcast
          this.emit("playerAction", {
            playerId: data.playerId,
            actions: { gunSpawn: true },
          });
          break;

        case "d":
          // Dance action
          this.emit("playerAction", {
            playerId: data.playerId,
            actions: { dance: true },
          });
          break;

        case "err":
          // Server validation error - only log if not a repeated INVALID_MESSAGE
          if (data.code !== "INVALID_MESSAGE") {
            console.error("Server error:", data.code, data.msg);
          }
          this.emit("error", data);
          break;

        default:
          // Emit event with the message type as the event name
          if (messageType) {
            this.emit(messageType, data);
          }
      }
    } catch (error) {
      console.error("Failed to handle message:", error);
    }
  }

  /**
   * Disconnect from server
   */
  disconnect() {
    if (this.conn) {
      this.conn.close();
    }
    this.connected = false;
    this.sessionID = null;
  }
}

// Legacy Socket.IO compatibility wrapper
export class GameServerClient {
  constructor() {
    this.client = new WorldServerClient();

    // Create a proper event emitter for the socket interface
    this.socketListeners = new Map();

    this.socket = {
      emit: (event, data) => this.handleEmit(event, data),
      on: (event, callback) => this.addSocketListener(event, callback),
      off: (event, callback) => this.removeSocketListener(event, callback),
    };
    this.connected = false;
    this.cachedUsername = null;
    this.joinable = true;
    this.sessionID = null;
  }

  /**
   * Add socket event listener
   */
  addSocketListener(event, callback) {
    if (!this.socketListeners.has(event)) {
      this.socketListeners.set(event, []);
    }
    this.socketListeners.get(event).push(callback);
  }

  /**
   * Remove socket event listener
   */
  removeSocketListener(event, callback) {
    if (!this.socketListeners.has(event)) return;
    const callbacks = this.socketListeners.get(event);
    const index = callbacks.indexOf(callback);
    if (index > -1) {
      callbacks.splice(index, 1);
    }
  }

  /**
   * Emit socket event to all listeners
   */
  emitSocketEvent(event, data) {
    if (!this.socketListeners.has(event)) return;
    this.socketListeners.get(event).forEach((callback) => callback(data));
  }

  /**
   * Handle Socket.IO style emit
   */
  handleEmit(event, data) {
    switch (event) {
      case "new player":
        this.join(data, () => {});
        break;
      case "player input":
        // Extract mx from direction if provided
        if (typeof data === "number") {
          this.client.sendInput(data);
        } else if (data && typeof data === "object") {
          this.client.sendInput(
            data.direction || 0,
            data.mx,
            data.mz,
            data.yaw,
            data.jump,
          );
        }
        break;
      case "player action":
        this.client.sendAction(data.action, data.payload);
        break;
    }
  }

  /**
   * Convert WorldServer game state format to Socket.IO format
   * Maps OnlineLounge engine state to format expected by DigitalPlanet
   */
  convertGameState(state) {
    const converted = {
      // Map WorldServer players to Socket.IO player format
      // Filter out the local player - only include remote players
      players: (state.players || [])
        .filter((p) => p.id !== this.sessionID) // Exclude local player
        .map((p) => ({
          playerId: p.id,
          username: p.name,
          x: p.x,
          y: p.y,
          lookIndex: p.lookIndex || 0,
          item: null, // Not provided by server yet
          currentArea: 1, // OnlineLounge is all area 1 (unified 2D space)
          stats: p.stats || {},
        })),
      // Map items to coins format (loose coins on ground)
      coins: (state.items || [])
        .filter((item) => item.itemType === 2) // itemType 2 = Coin
        .map((coin) => ({
          itemId: coin.id,
          x: coin.x,
          y: coin.y,
        })),
      // Map bullets to game format
      bullets: (state.bullets || []).map((b) => ({
        bulletId: b.id,
        x: b.x,
        y: b.y,
        direction: 0, // Calculate from vx, vy if needed
        playerId: b.playerId,
      })),
      // Include treasures if available
      treasures: state.treasures || [],
      // Include raw state for debugging
      _raw: state,
    };

    return converted;
  }

  /**
   * Connect to server
   */
  async connect(username, onProgress = null, onDetailedProgress = null) {
    try {
      this.sessionID = await this.client.connect(
        username,
        onProgress,
        onDetailedProgress,
      );
      this.connected = true;

      // Listen for game state updates
      this.client.on("state", (state) => {
        // Convert WorldServer format to Socket.IO format for backward compatibility
        const convertedState = this.convertGameState(state);
        // Emit to socket listeners (DigitalPlanet scene)
        this.emitSocketEvent("state", convertedState);
      });

      this.client.on("gameSnapshot", (state) => {
        const convertedState = this.convertGameState(state);
        // Emit to socket listeners (DigitalPlanet scene)
        this.emitSocketEvent("state", convertedState);
      });

      this.client.on("error", (error) => {
        // Suppress repeated INVALID_MESSAGE errors (protocol mismatch, not critical)
        if (error.code !== "INVALID_MESSAGE") {
          console.error("Connection error:", error);
        }
        this.joinable = false;
        this.emitSocketEvent("error", error);
      });

      this.client.on("welcome", () => {
        this.sessionID = this.client.sessionID;
      });

      this.client.on("disconnected", () => {
        this.connected = false;
        this.emitSocketEvent("disconnect", {});
      });

      return this.sessionID;
    } catch (error) {
      console.error("Connection failed:", error);
      this.joinable = false;
      throw error;
    }
  }

  /**
   * Send message to server
   */
  send(message) {
    return this.client.send(message);
  }

  /**
   * Listen for events (delegate to client)
   */
  on(event, callback) {
    return this.client.on(event, callback);
  }

  /**
   * Listen for events once (delegate to client)
   */
  once(event, callback) {
    return this.client.once(event, callback);
  }

  /**
   * Stop listening for events (delegate to client)
   */
  off(event, callback) {
    return this.client.off(event, callback);
  }

  /**
   * Join game (Socket.IO style)
   */
  join(player, onConnectCallback) {
    // The connection joined when it opened (and joins again on reconnecting)
    // Wait for sessionID to be set from welcome message before calling callback
    if (this.sessionID && this.sessionID !== this.jwt) {
      // Already have a real sessionID from welcome message
      onConnectCallback(this.sessionID);
    } else {
      // Wait for welcome message to arrive
      this.once("welcome", (data) => {
        onConnectCallback(this.sessionID);
      });
    }
  }

  /**
   * Disconnect
   */
  disconnect() {
    this.client.disconnect();
  }

  /**
   * Send input (movement) to server
   */
  sendInput(direction = 0, mx = undefined, mz = 0, yaw = 0, jump = false) {
    return this.client.sendInput(direction, mx, mz, yaw, jump);
  }
}
