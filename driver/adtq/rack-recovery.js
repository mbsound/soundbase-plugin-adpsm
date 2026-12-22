import { networkInterfaces } from 'node:os';

// A failed host-owned rack stays in the shell registry. Discovery refreshes
// its address but does not reopen it. Use the existing discovery clock and
// the shell's single-flight open so a host retry cannot race another session.
export function attachRackRecovery(
  runtime,
  { isAdtq, productFor, getBrowser },
  {
    now = Date.now,
    interfaces = networkInterfaces,
    sightings = () => getBrowser()?.devices() ?? [],
    browse = getBrowser,
  } = {}
) {
  const { registry, events, plugin } = runtime;
  const waiting = new WeakMap();
  const routed = new WeakSet();
  const list = registry.list.bind(registry);
  const emit = events.emit.bind(events);
  const fatal = registry.handleFatal.bind(registry);
  const create = plugin.createMonitoringAdapter.bind(plugin);
  const discover = plugin.discoverDevices.bind(plugin);
  const current = (id) => waiting.get(registry.devices.get(id));

  registry.list = () => list().filter((row) => !current(row.id));
  registry.handleFatal = (entry, error) => {
    const rack = entry.monitoringAdapter;
    if (!rack?.identity?.cidText || rack.simulated || entry.discovered || entry.closed) {
      return fatal(entry, error);
    }
    const { id } = entry;
    const lostAt = now();
    waiting.set(entry, {
      host: rack.host,
      cid: rack.identity.cidText,
      lostAt,
      next: lostAt,
      localIp: rack.unit?.session?.localIp,
      retryBrowseAt: lostAt,
      browseDelay: 3000,
      delay: 1000,
      opening: null,
    });
    fatal(entry, error);
    // A status change alone leaves the saved row green in Desktop 2.29.
    // Withdraw the live copy, keeping the saved row and channel assignments.
    const status = { status: 'disconnected', message: 'Offline' };
    const device = { ...registry.summarize(entry), status };
    emit('device-state', {
      deviceId: id,
      patches: [
        { key: 'connection', scope: 'device', operation: 'replace', value: { connected: false } },
        {
          key: 'sessionHealth',
          scope: 'device',
          operation: 'replace',
          value: { status: 'degraded', reason: 'Waiting for rack discovery', lastInboundAt: null },
        },
        { key: 'meters', scope: 'device', operation: 'replace', value: { timestamp: lostAt, channels: {} } },
      ],
    });
    emit('device-status', { deviceId: id, status, device });
    emit('device-removed', { deviceId: id });
    registry.noteEnumerationInterest();
  };

  // Preserve initial property patches until the shell accepts the replacement
  // adapter. No state from a failed attempt may relight the saved row.
  events.emit = (type, payload) => {
    const id = payload?.deviceId ?? payload?.device?.id;
    const pending = current(id);
    if (!pending) return emit(type, payload);
    // Only this handler may publish the replacement row. Discovery alone
    // cannot establish that the new control session has opened.
    if (type === 'device-added') return;
    const attempt = pending.opening;
    if (type === 'device-state') {
      if (attempt && !attempt.adapter.closed) attempt.initial.push(payload);
      return;
    }
    if (type === 'device-status') {
      const entry = registry.devices.get(id);
      if (!attempt || entry.closed) return;
      if (attempt.adapter.closed) {
        pending.opening = null;
        return;
      }
      // The shell assigns monitoringAdapter only after open() succeeds.
      // A late OK from the old session must not commit the new snapshot.
      if (
        payload.status.status !== 'ok' ||
        entry.monitoringAdapter !== attempt.adapter ||
        !attempt.adapter.ready
      )
        return;
      waiting.delete(entry);
      emit('device-added', { device: registry.summarize(entry) });
      for (const patch of attempt.initial) emit('device-state', patch);
      plugin.log('info', 'Rack session restored after rediscovery.');
    }
    return emit(type, payload);
  };

  function match(entry, pending) {
    const atHost = sightings().filter((r) => r.ip === pending.host);
    if (atHost.length !== 1) return null;
    const reply = atHost[0];
    return reply.lastSeen > pending.lostAt &&
      reply.cidText === pending.cid &&
      isAdtq(reply) &&
      productFor(reply) === entry.product
      ? reply
      : null;
  }
  plugin.createMonitoringAdapter = (device) => {
    const rack = create(device);
    const entry = registry.devices.get(device.id);
    const pending = waiting.get(entry);
    if (pending) {
      pending.opening = { adapter: rack, initial: [] };
      rack.recoveryLookup = (host) => {
        const reply = match(entry, pending);
        if (!reply || host !== pending.host) throw new Error('Waiting for the original rack');
        return reply;
      };
    }
    return rack;
  };

  plugin.discoverDevices = async () => {
    const results = await discover();
    if (registry.closed) return results;
    // Windows can list a returning address before it accepts multicast on
    // that address. Include the saved rack in the existing unicast round
    // until it replies. Only retry a missing interface that carried this rack.
    const scan = browse();
    const direct = new Set();
    let addresses;
    for (const entry of registry.devices.values()) {
      const rack = entry.monitoringAdapter;
      const ip = rack?.unit?.session?.localIp;
      if (ip && !rack.simulated) {
        addresses ??= new Set(
          Object.values(interfaces())
            .flat()
            .map((item) => item.address)
        );
        if (addresses.has(ip)) routed.add(rack);
        else if (routed.has(rack)) rack.fatal(new Error('Rack network interface unavailable'));
      }
      const pending = waiting.get(entry);
      if (!pending || entry.closed) continue;
      registry.noteEnumerationInterest();
      if (entry.openPromise || now() < pending.next) continue;
      if (!match(entry, pending)) {
        if (!scan?.running) continue;
        addresses ??= new Set(
          Object.values(interfaces())
            .flat()
            .map((item) => item.address)
        );
        if (!addresses.has(pending.localIp)) continue;
        direct.add(pending.host);
        if (
          scan.multicast &&
          scan.set &&
          !scan.ticking &&
          now() >= pending.retryBrowseAt &&
          !scan.set.ifaces.some((iface) => iface.localIp === pending.localIp)
        ) {
          scan.closeSockets();
          pending.retryBrowseAt = now() + pending.browseDelay;
          pending.browseDelay = Math.min(15000, pending.browseDelay * 2);
          plugin.log('info', 'Retrying rack discovery on the restored interface.');
        }
        continue;
      }
      if (!pending.requested) {
        // Desktop 2.29 stops recording when the live copy disappears.
        // Wait for an exact match before asking it to reopen the saved row.
        pending.requested = true;
        pending.next = now() + 2500;
        const status = { status: 'disconnected', message: 'Offline' };
        emit('device-added', { device: { ...registry.summarize(entry), status } });
        emit('device-state', {
          deviceId: entry.id,
          patches: [
            {
              key: 'sessionHealth',
              scope: 'device',
              operation: 'replace',
              value: { status: 'disconnected', reason: 'Rack connection lost', lastInboundAt: null },
            },
          ],
        });
        emit('device-removed', { deviceId: entry.id });
        plugin.log('info', 'Original rack detected. Requested saved channel restart.');
        continue;
      }
      plugin.log('info', 'Reopening rack session on the existing adapter entry.');
      registry.ensureOpen(entry).catch(() => {
        pending.opening = null;
        pending.next = now() + pending.delay;
        pending.delay = Math.min(15000, pending.delay * 2);
      });
    }
    // discover() resets targets from the user configuration on each poll.
    if (direct.size) scan.setTargets(new Set([...scan.targets, ...direct]));
    return results;
  };
  return runtime;
}
