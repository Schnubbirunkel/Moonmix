-- Moonmix bridge for REAPER 6.37 or newer. Reads request.json beside this script, answers in response.json.
-- It opens no network connection and can neither delete tracks nor edit items or MIDI.
local r = reaper
local DIR = debug.getinfo(1, 'S').source:sub(2):match('^(.*[/\\])')
local REQ, RES, TMP, ALIVE = DIR .. 'request.json', DIR .. 'response.json', DIR .. 'response.tmp', DIR .. 'alive.txt'
local PREFIX = 'Moonmix #'
local RUN = tostring(os.time()) .. math.floor(r.time_precise() * 1000)

---------------------------------------------------------------- JSON
local null = {}
local function decode(s)
  local pos = 1
  local value
  local function ws() pos = s:find('%S', pos) or #s + 1 end
  local function str()
    local out = {}
    pos = pos + 1
    while true do
      local a = s:find('["\\]', pos)
      if not a then error('bad string') end
      out[#out + 1] = s:sub(pos, a - 1)
      if s:sub(a, a) == '"' then pos = a + 1 return table.concat(out) end
      local e = s:sub(a + 1, a + 1)
      if e == 'u' then
        local cp = tonumber(s:sub(a + 2, a + 5), 16)
        pos = a + 6
        if cp >= 0xD800 and cp < 0xDC00 then
          cp = 0x10000 + (cp - 0xD800) * 1024 + tonumber(s:sub(pos + 2, pos + 5), 16) - 0xDC00
          pos = pos + 6
        end
        out[#out + 1] = utf8.char(cp)
      else
        out[#out + 1] = ({ n = '\n', t = '\t', r = '\r', b = '\b', f = '\f' })[e] or e
        pos = a + 2
      end
    end
  end
  function value()
    ws()
    local c = s:sub(pos, pos)
    if c == '"' then return str() end
    if c == '{' or c == '[' then
      local out, close = {}, c == '{' and '}' or ']'
      pos = pos + 1; ws()
      if s:sub(pos, pos) == close then pos = pos + 1 return out end
      while true do
        if close == '}' then ws(); local k = str(); ws(); pos = pos + 1; local v = value(); if v ~= null then out[k] = v end
        else out[#out + 1] = value() end
        ws()
        local d = s:sub(pos, pos)
        pos = pos + 1
        if d == close then return out end
      end
    end
    for word, v in pairs({ ['true'] = true, ['false'] = false, ['null'] = null }) do
      if s:sub(pos, pos + #word - 1) == word then pos = pos + #word return v end
    end
    local n = s:match('^-?[%d.eE+-]+', pos)
    pos = pos + #n
    return tonumber(n)
  end
  return value()
end
local ARRAY = {}
local function array(t) return setmetatable(t or {}, ARRAY) end
local function encode(v)
  local t = type(v)
  if t == 'number' then
    if v ~= v or v == math.huge or v == -math.huge then return 'null' end
    return (string.format('%.15g', v):gsub(',', '.'))
  elseif t == 'boolean' then return tostring(v)
  elseif t == 'string' then
    if not utf8.len(v) then v = v:gsub('[\128-\255]', '?') end
    return '"' .. v:gsub('[%c"\\]', function(c) return string.format('\\u%04x', c:byte()) end) .. '"'
  elseif t == 'table' then
    local out = {}
    if getmetatable(v) == ARRAY then
      for i, x in ipairs(v) do out[i] = encode(x) end
      return '[' .. table.concat(out, ',') .. ']'
    end
    for k, x in pairs(v) do out[#out + 1] = encode(tostring(k)) .. ':' .. encode(x) end
    return '{' .. table.concat(out, ',') .. '}'
  end
  return 'null'
end

---------------------------------------------------------------- Helpers
local function db(v) return v > 0.0000001 and 20 * math.log(v, 10) or -150 end
local function amp(d) return d <= -150 and 0 or 10 ^ (d / 20) end
local function track(id)
  if id == 'master' then return r.GetMasterTrack(0) end
  for i = 0, r.CountTracks(0) - 1 do
    local t = r.GetTrack(0, i)
    if r.GetTrackGUID(t) == id then return t end
  end
  error('No such track')
end
local function trackName(t) local _, n = r.GetTrackName(t) return n end
local function fxIndex(t, slot)
  for i = 0, r.TrackFX_GetCount(t) - 1 do if r.TrackFX_GetFXGUID(t, i) == slot then return i end end
  error('No such plug-in on this track')
end
local function serial(name) return name and tonumber(name:match('^Moonmix #(%d+)')) or nil end
local counter = 0
-- Every change is one named, numbered undo step.
local function edit(label, fn)
  counter = counter + 1
  r.Undo_BeginBlock2(0)
  r.PreventUIRefresh(1)
  local ok, res = pcall(fn)
  r.PreventUIRefresh(-1)
  r.Undo_EndBlock2(0, PREFIX .. counter .. ' ' .. (label or ''):gsub('^Moonmix: ', ''), -1)
  r.TrackList_AdjustWindows(false)
  r.UpdateArrange()
  if not ok then error(res, 0) end
  return res
end

local UNIT = { k = 1000, khz = 1000, hz = 1, ms = 1, s = 1000, sec = 1000 }
local function parse(text)
  local s = tostring(text):lower():gsub('−', '-'):gsub('^%s+', '')
  if s:find('^%-%s*inf') or s:find('^%-∞') then return -1e6 end
  if s:find('^%+?inf') then return 1e6 end
  if s:find('^%d+%s*/%s*%d') then return nil end -- A note length such as 1/8 is a name, not a number.
  local side, n = s:match('^([lr])%s*(%d+%.?%d*)$')
  if side then return (side == 'l' and -1 or 1) * tonumber(n) end
  local num, unit = s:match('^([+-]?%s*%d*[.,]?%d+)%s*(%a*)')
  if not num then return nil end
  num = tonumber((num:gsub('%s', ''):gsub(',', '.'):gsub('^%+', '')))
  if not num then return nil end
  if unit ~= '' and #unit > 3 then return num end
  return num * (UNIT[unit] or 1)
end
local function seek(target, probe)
  local want = parse(target)
  if not want then
    local text, partial = tostring(target):lower():match('^%s*(.-)%s*$'), nil
    for i = 0, 100 do
      local shown = probe(i / 100):match('^%s*(.-)%s*$')
      if shown:lower() == text then return i / 100, shown, true end
      if not partial and shown:lower():find(text, 1, true) then partial = i / 100 end
    end
    if partial then return partial, probe(partial), true end
    return nil
  end
  local best
  local function at(n)
    local p = { n = n, v = parse(probe(n)) }
    if p.v and (not best or math.abs(p.v - want) < math.abs(best.v - want)) then best = p end
    return p
  end
  local function close() return best and math.abs(best.v - want) <= math.max(math.abs(want) < 1 and 0.01 or 0.05, math.abs(want) * 0.01) end
  local function between(a, b) return a.v and b.v and (a.v - want) * (b.v - want) <= 0 end
  local function bisect(a, b)
    for _ = 1, 16 do
      if close() then return end
      local m = at((a.n + b.n) / 2)
      if not m.v then return end
      if between(a, m) then b = m else a = m end
    end
  end
  local lo, hi = at(0), at(1)
  if between(lo, hi) then bisect(lo, hi) end
  if not close() then
    local prev = lo
    for i = 1, 32 do
      if close() then break end
      local p = at(i / 32)
      if between(prev, p) then bisect(prev, p) end
      prev = p
    end
  end
  if not best then return nil end
  return best.n, probe(best.n), close()
end

-- REAPER wants a real track in SetOnlyTrackSelected, so an empty selection is made by hand.
local function select(tracks)
  r.SetTrackSelected(r.GetMasterTrack(0), false)
  for i = 0, r.CountTracks(0) - 1 do r.SetTrackSelected(r.GetTrack(0, i), false) end
  for _, t in ipairs(tracks) do r.SetTrackSelected(t, true) end
end

-- Fader and pan envelopes add to the fader: this leaves one point that changes nothing.
local function neutral(env, target)
  r.DeleteEnvelopePointRange(env, -1, r.GetProjectLength(0) + 3600)
  local v = target.what == 'gain' and r.ScaleToEnvelopeMode(r.GetEnvelopeScalingMode(env), 1) or 0
  if r.CountEnvelopePoints(env) > 0 then r.SetEnvelopePoint(env, 0, 0, v, 0, 0, false, false)
  else r.InsertEnvelopePoint(env, 0, v, 0, 0, false, false) end
end
local function envelope(t, target)
  if target.what == 'param' then
    local env = r.GetFXEnvelope(t, fxIndex(t, target.slot), tonumber(target.param), true)
    if not env then error('This parameter cannot be automated') end
    return env
  end
  local name, command = 'Volume', 40406
  if target.what == 'pan' then name, command = 'Pan', 40407 end
  local env = r.GetTrackEnvelopeByName(t, name)
  if env then return env end
  -- REAPER makes the envelope when it is first shown. Depending on its preferences it also moves the
  -- fader into the envelope: put the fader back, so that the level survives clearing the automation.
  local control = target.what == 'pan' and 'D_PAN' or 'D_VOL'
  local fader = r.GetMediaTrackInfo_Value(t, control)
  local selected = {}
  for i = 0, r.CountSelectedTracks2(0, true) - 1 do selected[#selected + 1] = r.GetSelectedTrack2(0, i, true) end
  select({ t })
  r.Main_OnCommand(command, 0)
  env = r.GetTrackEnvelopeByName(t, name)
  if not env then r.Main_OnCommand(command, 0); env = r.GetTrackEnvelopeByName(t, name) end
  select(selected)
  if not env then error('REAPER did not create the envelope') end
  r.SetMediaTrackInfo_Value(t, control, fader)
  neutral(env, target)
  return env
end
-- What an envelope reads at a time, in its own scale.
local function envelopeAt(env, sec)
  local _, v = r.Envelope_Evaluate(env, sec, 48000, 1)
  return v
end

---------------------------------------------------------------- Commands
local cmd = {}
function cmd.status()
  local _, path = r.EnumProjects(-1)
  return { session = (path or ''):match('([^/\\]+)%.[rR][pP][pP]$') or 'Untitled', id = RUN .. (path or ''), version = r.GetAppVersion(), protocol = 8 }
end
function cmd.overview()
  local out = { channels = array(), markers = array(), tempo = r.Master_GetTempo(), length_s = r.GetProjectLength(0), name = cmd.status().session, daw = 'REAPER' }
  local function add(t, id, folder)
    local fx, sends = array(), array()
    local instrument = r.TrackFX_GetInstrument(t)
    for i = 0, r.TrackFX_GetCount(t) - 1 do
      local _, name = r.TrackFX_GetFXName(t, i, '')
      local _, preset = r.TrackFX_GetPreset(t, i, '')
      fx[#fx + 1] = { slot = r.TrackFX_GetFXGUID(t, i), plugin = name, preset = preset ~= '' and preset or nil, bypassed = not r.TrackFX_GetEnabled(t, i), instrument = i == instrument }
    end
    if id ~= 'master' then
      for i = 0, r.GetTrackNumSends(t, 0) - 1 do
        local dest = r.GetTrackSendInfo_Value(t, 0, i, 'P_DESTTRACK')
        sends[#sends + 1] = {
          id = tostring(i), to = trackName(dest), to_id = r.GetTrackGUID(dest), gain_db = db(r.GetTrackSendInfo_Value(t, 0, i, 'D_VOL')),
          pre_fader = r.GetTrackSendInfo_Value(t, 0, i, 'I_SENDMODE') ~= 0, mute = r.GetTrackSendInfo_Value(t, 0, i, 'B_MUTE') == 1,
        }
      end
    end
    local kind = id == 'master' and 'master' or r.GetMediaTrackInfo_Value(t, 'I_FOLDERDEPTH') == 1 and 'folder'
      or r.CountTrackMediaItems(t) == 0 and r.GetTrackNumSends(t, -1) > 0 and 'bus' or instrument >= 0 and 'instrument' or 'audio'
    out.channels[#out.channels + 1] = {
      id = id, name = id == 'master' and 'MASTER' or trackName(t), kind = kind, stereo = true, folder = folder, gain_db = db(r.GetMediaTrackInfo_Value(t, 'D_VOL')),
      pan = r.GetMediaTrackInfo_Value(t, 'D_PAN') * 100, width = r.GetMediaTrackInfo_Value(t, 'D_WIDTH') * 100,
      mute = r.GetMediaTrackInfo_Value(t, 'B_MUTE') == 1, solo = r.GetMediaTrackInfo_Value(t, 'I_SOLO') > 0,
      automation = ({ [0] = 'trim/read', 'read', 'touch', 'write', 'latch', 'latch preview' })[math.floor(r.GetTrackAutomationMode(t))],
      output = id ~= 'master' and (r.GetMediaTrackInfo_Value(t, 'B_MAINSEND') == 1 and (folder and 'parent folder' or 'MASTER') or 'sends only') or nil, inserts = fx, sends = sends,
    }
  end
  for i = 0, r.CountTracks(0) - 1 do
    local t = r.GetTrack(0, i)
    local parent = r.GetParentTrack(t)
    add(t, r.GetTrackGUID(t), parent and r.GetTrackGUID(parent) or nil)
  end
  add(r.GetMasterTrack(0), 'master')
  local i = 0
  while true do
    local ok, region, pos, stop, name, number = r.EnumProjectMarkers(i)
    if ok == 0 then break end
    local _, measure = r.TimeMap2_timeToBeats(0, pos)
    out.markers[#out.markers + 1] = { name = name ~= '' and name or '#' .. number, sec = pos, bar = math.floor(measure) + 1, region = region or nil, end_sec = region and stop or nil }
    i = i + 1
  end
  return out
end
function cmd.barToSec(a) return (r.TimeMap_GetMeasureInfo(0, a.bar - 1)) end
function cmd.setMix(a)
  return edit(a.label, function()
    for _, c in ipairs(a.changes) do
      local t = track(c.id)
      local function set(key, v) r.SetMediaTrackInfo_Value(t, key, v) end
      if c.gain_db then set('D_VOL', amp(c.gain_db)) end
      if c.pan then set('D_PAN', c.pan / 100) end
      if c.width then set('D_WIDTH', c.width / 100) end
      if c.mute ~= nil then set('B_MUTE', c.mute and 1 or 0) end
      if c.solo ~= nil then set('I_SOLO', c.solo and 2 or 0) end
    end
    return true
  end)
end
function cmd.createBus(a)
  return edit(a.label, function()
    local n = r.CountTracks(0)
    r.InsertTrackAtIndex(n, true)
    local t = r.GetTrack(0, n)
    r.GetSetMediaTrackInfo_String(t, 'P_NAME', a.name, true)
    return { id = r.GetTrackGUID(t) }
  end)
end
local function sendTo(t, dest)
  for i = 0, r.GetTrackNumSends(t, 0) - 1 do if r.GetTrackSendInfo_Value(t, 0, i, 'P_DESTTRACK') == dest then return i end end
end
function cmd.routeOutput(a)
  return edit('Output', function()
    local t = track(a.id)
    local dest = a.bus ~= 'master' and track(a.bus) or nil
    if dest == t then error('A track cannot feed itself') end
    -- The send that was the output until now goes, or the track would be heard twice.
    for i = r.GetTrackNumSends(t, 0) - 1, 0, -1 do
      local _, mark = r.GetSetTrackSendInfo_String(t, 0, i, 'P_EXT:moonmix_output', '', false)
      if mark == '1' and r.GetTrackSendInfo_Value(t, 0, i, 'P_DESTTRACK') ~= dest then r.RemoveTrackSend(t, 0, i) end
    end
    if not dest then r.SetMediaTrackInfo_Value(t, 'B_MAINSEND', 1) return true end
    local i = sendTo(t, dest) or r.CreateTrackSend(t, dest)
    r.SetTrackSendInfo_Value(t, 0, i, 'D_VOL', 1)
    r.SetTrackSendInfo_Value(t, 0, i, 'I_SENDMODE', 0)
    r.SetTrackSendInfo_Value(t, 0, i, 'B_MUTE', 0)
    r.GetSetTrackSendInfo_String(t, 0, i, 'P_EXT:moonmix_output', '1', true)
    r.SetMediaTrackInfo_Value(t, 'B_MAINSEND', 0)
    return true
  end)
end
function cmd.setSend(a)
  return edit(a.label, function()
    local t, dest, o = track(a.id), track(a.bus), a.options
    local i = sendTo(t, dest)
    if o.remove then if i then r.RemoveTrackSend(t, 0, i) end return true end
    if not i then i = r.CreateTrackSend(t, dest); r.SetTrackSendInfo_Value(t, 0, i, 'I_SENDMODE', 0) end
    if o.gain_db then r.SetTrackSendInfo_Value(t, 0, i, 'D_VOL', amp(o.gain_db)) end
    if o.pre_fader ~= nil then r.SetTrackSendInfo_Value(t, 0, i, 'I_SENDMODE', o.pre_fader and 3 or 0) end
    if o.mute ~= nil then r.SetTrackSendInfo_Value(t, 0, i, 'B_MUTE', o.mute and 1 or 0) end
    return true
  end)
end
function cmd.listPlugins(a)
  local out, i, words = array(), 0, {}
  for w in (a.search or ''):lower():gmatch('%S+') do words[#words + 1] = w end
  while true do
    local ok, name, ident = r.EnumInstalledFX(i)
    if not ok then break end
    local kind, hit = name:match('^(%w+): '), true
    for _, w in ipairs(words) do if not name:lower():find(w, 1, true) then hit = false end end
    if hit and ((kind or ''):sub(-1) == 'i') == (a.instruments == true) then out[#out + 1] = { id = name, name = name } end
    i = i + 1
  end
  return out
end
function cmd.insertPlugin(a)
  return edit('Insert ' .. a.plugin, function()
    local t = track(a.id)
    local i = r.TrackFX_AddByName(t, a.plugin, false, a.position and -1000 - a.position or -1)
    if i < 0 then error('REAPER could not load "' .. a.plugin .. '"') end
    if a.preset and not r.TrackFX_SetPreset(t, i, a.preset) then r.TrackFX_Delete(t, i); error('No preset "' .. a.preset .. '"') end
    return { slot = r.TrackFX_GetFXGUID(t, i) }
  end)
end
function cmd.removePlugin(a) return edit('Remove plug-in', function() local t = track(a.id) return r.TrackFX_Delete(t, fxIndex(t, a.slot)) end) end
function cmd.bypassPlugin(a) return edit('Bypass', function() local t = track(a.id) r.TrackFX_SetEnabled(t, fxIndex(t, a.slot), not a.bypassed) return true end) end
function cmd.movePlugin(a) return edit('Move plug-in', function() local t = track(a.id) r.TrackFX_CopyToTrack(t, fxIndex(t, a.slot), t, a.position, true) return true end) end
function cmd.params(a)
  local t, out = track(a.id), array()
  local fx = fxIndex(t, a.slot)
  for p = 0, r.TrackFX_GetNumParams(t, fx) - 1 do
    local _, name = r.TrackFX_GetParamName(t, fx, p, '')
    if name ~= '' and not name:find('^MIDI CC') and not name:find('^%-?$') then
      local _, shown = r.TrackFX_GetFormattedParamValue(t, fx, p, '')
      out[#out + 1] = { id = tostring(p), name = name, value = shown, normalized = r.TrackFX_GetParamNormalized(t, fx, p) }
    end
  end
  return out
end
function cmd.setParams(a)
  return edit('Parameters', function()
    local t, out = track(a.id), array()
    local fx = fxIndex(t, a.slot)
    for _, c in ipairs(a.changes) do
      local p = tonumber(c.id)
      local function shown() local _, s = r.TrackFX_GetFormattedParamValue(t, fx, p, '') return s end
      local function probe(n) r.TrackFX_SetParamNormalized(t, fx, p, n) return shown() end
      local _, name = r.TrackFX_GetParamName(t, fx, p, '')
      local before, old, warning = shown(), r.TrackFX_GetParamNormalized(t, fx, p), nil
      if c.normalized then probe(c.normalized)
      else
        local n, _, exact = seek(c.to, probe)
        if not n then probe(old); warning = 'value not found, left unchanged'
        elseif not exact then warning = 'closest value the plug-in allows' end
      end
      r.TrackFX_EndParamEdit(t, fx, p)
      out[#out + 1] = { param = name, before = before, now = shown(), warning = warning }
    end
    return out
  end)
end
-- A plug-in with everything it stores, as REAPER writes it into a project. Without its automation, which belongs to the song.
function cmd.savePlugin(a)
  local t = track(a.id)
  local fx = fxIndex(t, a.slot)
  local ok, chunk = r.GetTrackStateChunk(t, '', false)
  if not ok then error('REAPER did not hand out the settings') end
  local depth, chain, n, skip, out = 0, false, -1, nil, {}
  for line in chunk:gmatch('[^\r\n]+') do
    local word = line:match('^%s*(%S*)') or ''
    local opens, closes = word:sub(1, 1) == '<', word == '>'
    if opens then depth = depth + 1 end
    if depth == 2 and word == '<FXCHAIN' then chain = true
    elseif chain then
      if depth == 2 and word == 'BYPASS' then n = n + 1 end
      if depth == 2 and closes then break end
      if opens and depth == 3 and (word == '<PARMENV' or word == '<PROGRAMENV') then skip = true end
      if n == fx and not skip and word ~= 'FXID' then out[#out + 1] = line end
      if closes and depth == 3 then skip = nil end
    end
    if closes then depth = depth - 1 end
  end
  if #out == 0 then error('REAPER did not hand out the settings') end
  local known, name = r.TrackFX_GetNamedConfigParm(t, fx, 'original_name')
  if not known then _, name = r.TrackFX_GetFXName(t, fx, '') end
  return { chunk = table.concat(out, '\n'), name = name }
end
local function installed(name)
  local function bare(s) return (s:gsub('%s*%(%d+ out%)$', '')) end
  local i = 0
  while true do
    local ok, other = r.EnumInstalledFX(i)
    if not ok then return false end
    if bare(other) == bare(name) then return true end
    i = i + 1
  end
end
-- Puts a saved plug-in on a track: in place of `slot` if given, else after the others.
function cmd.loadPlugin(a)
  if not installed(a.name) then error('not_installed', 0) end -- REAPER would stop and ask.
  return edit('Preset', function()
    local t = track(a.id)
    local dir, name = r.GetResourcePath() .. '/FXChains', 'Moonmix-' .. RUN .. '.RfxChain'
    r.RecursiveCreateDirectory(dir, 0)
    local f = io.open(dir .. '/' .. name, 'wb')
    if not f then error('The FXChains folder of REAPER cannot be written') end
    f:write(a.chunk, '\n') f:close()
    local before = r.TrackFX_GetCount(t)
    r.TrackFX_AddByName(t, name, false, -1)
    os.remove(dir .. '/' .. name)
    if r.TrackFX_GetCount(t) ~= before + 1 then error('REAPER could not load the plug-in') end
    local to = a.slot and fxIndex(t, a.slot) or nil
    if to then
      r.TrackFX_Delete(t, to)
      if to < before - 1 then r.TrackFX_CopyToTrack(t, before - 1, t, to, true) end
    end
    return { slot = r.TrackFX_GetFXGUID(t, to or before) }
  end)
end
function cmd.presets(a)
  local t = track(a.id)
  local fx = fxIndex(t, a.slot)
  local _, count = r.TrackFX_GetPresetIndex(t, fx)
  local _, name = r.TrackFX_GetPreset(t, fx, '')
  return { current = name, count = count, note = 'REAPER cannot list preset names. Load one by its exact name if you know it.' }
end
function cmd.loadPreset(a)
  return edit('Preset', function()
    local t = track(a.id)
    if not r.TrackFX_SetPreset(t, fxIndex(t, a.slot), a.name) then error('No preset "' .. a.name .. '"') end
    return true
  end)
end
local GUARD = 0.02
function cmd.writeAutomation(a)
  return edit(a.label, function()
    local t, what = track(a.id), a.target.what
    local fader = what == 'gain' and db(r.GetMediaTrackInfo_Value(t, 'D_VOL')) or what == 'pan' and r.GetMediaTrackInfo_Value(t, 'D_PAN') * 100 or 0
    if what == 'gain' and fader <= -150 then error('The fader is all the way down. Set its level first', 0) end
    local env = envelope(t, a.target)
    -- Plug-in parameters come as 0 to 1, but some count in units of their own.
    local low, high = 0, 1
    if what == 'param' then local _, l, h = r.TrackFX_GetParam(t, fxIndex(t, a.target.slot), tonumber(a.target.param)) if h > l then low, high = l, h end end
    local _, before = r.GetEnvelopeStateChunk(env, '', false)
    -- A bypassed envelope would do nothing.
    r.SetEnvelopeStateChunk(env, (before:gsub('\nACT %d', '\nACT 1', 1)), false)
    local mode = r.GetEnvelopeScalingMode(env)
    local first, last = a.points[1].sec, a.points[#a.points].sec
    -- Outside the written span everything stays as it was, without a long ramp to the next point.
    local left, right = envelopeAt(env, math.max(0, first - GUARD)), envelopeAt(env, last + GUARD)
    r.DeleteEnvelopePointRange(env, first - GUARD - 0.0001, last + (#a.points > 1 and GUARD or 0) + 0.0001)
    if first > GUARD then r.InsertEnvelopePoint(env, first - GUARD, left, 0, 0, false, true) end
    -- The points hold the level the fader would show; the envelope adds to the fader.
    local want = {}
    for i, p in ipairs(a.points) do
      local v = p.value
      if what == 'gain' then v = v <= -144 and 0 or amp(v - fader)
      elseif what == 'pan' then v = (fader - v) / 100
      else v = low + v * (high - low) end
      want[i] = v
      r.InsertEnvelopePoint(env, p.sec, what == 'gain' and r.ScaleToEnvelopeMode(mode, v) or v, 0, 0, false, true)
    end
    if #a.points > 1 then r.InsertEnvelopePoint(env, last + GUARD, right, 0, 0, false, true) end
    r.Envelope_SortPoints(env)
    -- Read it back the way REAPER plays it. If it differs, leave everything as it was.
    for i, p in ipairs(a.points) do
      local n = a.points[i + 1]
      if not (n and n.sec - p.sec < 0.001) and not (i > 1 and p.sec - a.points[i - 1].sec < 0.001) then
        local got, ok = envelopeAt(env, p.sec), nil
        if what == 'gain' then
          got = r.ScaleFromEnvelopeMode(mode, got)
          ok = math.abs(math.max(db(got), -90) - math.max(db(want[i]), -90)) < 0.5
        else ok = math.abs(got - want[i]) < 0.01 * (high - low) end
        if not ok then
          r.SetEnvelopeStateChunk(env, before, false)
          if what == 'gain' then error(string.format('REAPER would play %.1f dB instead of %.1f dB at %.2f s, so nothing was written', db(got) + fader, p.value, p.sec), 0) end
          error('REAPER did not take the values, so nothing was written', 0)
        end
      end
    end
    return true
  end)
end
function cmd.clearAutomation(a)
  return edit(a.label, function()
    local t, target = track(a.id), a.target
    local env = envelope(t, target)
    if target.what == 'param' then
      -- The control stays where it was before the first automated part.
      local base = envelopeAt(env, 0)
      r.DeleteEnvelopePointRange(env, -1, r.GetProjectLength(0) + 3600)
      if r.CountEnvelopePoints(env) > 0 then r.SetEnvelopePoint(env, 0, 0, base, 0, 0, false, false) else r.InsertEnvelopePoint(env, 0, base, 0, 0, false, false) end
    else neutral(env, target) end
    return true
  end)
end

-- With "Set media items offline when application is not active", REAPER lets go of all audio files
-- while the user is in Moonmix, and would render silence. It takes them back for the measurement.
local function mediaOnline()
  local _, option = r.get_config_var_string('offlineinact')
  if (tonumber(option) or 0) == 0 then return end
  for i = 0, r.CountMediaItems(0) - 1 do
    local take = r.GetActiveTake(r.GetMediaItem(0, i))
    local source = take and not r.TakeIsMIDI(take) and r.GetMediaItemTake_Source(take)
    if source and r.GetMediaSourceLength(source) == 0 then return r.Main_OnCommand(40101, 0) end -- Set all media online
  end
end
function cmd.render(a)
  if r.GetPlayState() ~= 0 then r.OnStopButton() end
  local numbers = { 'RENDER_SETTINGS', 'RENDER_BOUNDSFLAG', 'RENDER_CHANNELS', 'RENDER_SRATE', 'RENDER_STARTPOS', 'RENDER_ENDPOS', 'RENDER_TAILFLAG', 'RENDER_ADDTOPROJ', 'RENDER_DITHER', 'RENDER_NORMALIZE' }
  local strings = { 'RENDER_FILE', 'RENDER_PATTERN', 'RENDER_FORMAT', 'RENDER_FORMAT2' }
  local saved, selected = {}, {}
  for _, k in ipairs(numbers) do saved[k] = r.GetSetProjectInfo(0, k, 0, false) end
  for _, k in ipairs(strings) do local _, v = r.GetSetProjectInfo_String(0, k, '', false) saved[k] = v end
  for i = 0, r.CountSelectedTracks2(0, true) - 1 do selected[#selected + 1] = r.GetSelectedTrack2(0, i, true) end
  local dirty = r.IsProjectDirty(0)
  local files = array()
  local function go(settings, pattern)
    local v = { RENDER_SETTINGS = settings, RENDER_BOUNDSFLAG = 0, RENDER_CHANNELS = 2, RENDER_SRATE = 0, RENDER_STARTPOS = a.startSec, RENDER_ENDPOS = a.stopSec, RENDER_TAILFLAG = 0, RENDER_ADDTOPROJ = 0, RENDER_DITHER = 0, RENDER_NORMALIZE = 0 }
    for k, x in pairs(v) do r.GetSetProjectInfo(0, k, x, true) end
    r.GetSetProjectInfo_String(0, 'RENDER_FILE', a.dir, true)
    r.GetSetProjectInfo_String(0, 'RENDER_PATTERN', pattern, true)
    r.GetSetProjectInfo_String(0, 'RENDER_FORMAT', 'ZXZhdyAAAA==', true) -- 32-bit float WAV
    r.GetSetProjectInfo_String(0, 'RENDER_FORMAT2', '', true)
    mediaOnline()
    r.Main_OnCommand(42230, 0) -- Render with the current settings, close the window by itself
  end
  local ok, err = pcall(function()
    r.PreventUIRefresh(1)
    local stems, master = {}, false
    for _, id in ipairs(a.ids) do
      if id == 'master' then master = true else stems[#stems + 1] = track(id) end
    end
    select(stems)
    -- 3 means stems without the master; 2 alone renders nothing.
    if #stems > 0 then go(3, 'mm-$tracknumber') end
    if master then go(0, 'mm-master') end
  end)
  select(selected)
  for _, k in ipairs(numbers) do r.GetSetProjectInfo(0, k, saved[k], true) end
  for _, k in ipairs(strings) do r.GetSetProjectInfo_String(0, k, saved[k], true) end
  r.PreventUIRefresh(-1)
  if not ok then error(err, 0) end
  for _, id in ipairs(a.ids) do
    files[#files + 1] = id == 'master' and 'master' or math.floor(r.GetMediaTrackInfo_Value(track(id), 'IP_TRACKNUMBER'))
  end
  return { files = files, dirty = dirty }
end

-- States are known by the number in the name of the undo step that led to them.
function cmd.checkpoint()
  local n = serial(r.Undo_CanUndo2(0))
  if n then return n end
  counter = counter + 1
  -- REAPER only notes an undo step if something changed: here, a note of ours on the master track.
  r.Undo_BeginBlock2(0)
  r.GetSetMediaTrackInfo_String(r.GetMasterTrack(0), 'P_EXT:moonmix', RUN .. '-' .. counter, true)
  r.Undo_EndBlock2(0, PREFIX .. counter .. ' Start', -1)
  if serial(r.Undo_CanUndo2(0)) ~= counter then error('REAPER did not note an undo step. Is undo switched off in its preferences?', 0) end
  return counter
end
function cmd.locate()
  local undo, redo = r.Undo_CanUndo2(0), r.Undo_CanRedo2(0)
  return { top = serial(undo), empty = not undo or undo == '', redo = redo ~= nil and redo ~= '' }
end
function cmd.restore(a)
  local moved = 0
  local function here() return serial(r.Undo_CanUndo2(0)) end
  local function step(back)
    local name = back and r.Undo_CanUndo2(0) or not back and r.Undo_CanRedo2(0)
    if not name or name == '' then return false end
    if back then r.Undo_DoUndo2(0) moved = moved - 1 else r.Undo_DoRedo2(0) moved = moved + 1 end
    return true
  end
  r.PreventUIRefresh(1)
  -- Back to the nearest numbered step, then towards the wanted one.
  local ok = true
  while ok and not here() do ok = step(true) end
  local back = not here() or here() > a.token
  if not here() then ok = true back = false end
  while ok and here() ~= a.token do ok = step(back) end
  if not ok then
    while moved < 0 do step(false) end
    while moved > 0 do step(true) end
  end
  r.PreventUIRefresh(-1)
  if not ok then error('no_state', 0) end
  return true
end

---------------------------------------------------------------- Loop
local lastAlive = -10
local function read(path) local f = io.open(path, 'rb') if not f then return end local s = f:read('a') f:close() return s end
local function alive()
  lastAlive = r.time_precise()
  local f = io.open(ALIVE, 'wb')
  if f then f:write(tostring(os.time())) f:close() end
end
local function tick()
  if r.time_precise() - lastAlive > 1 then alive() end
  local text = read(REQ)
  if text then
    os.remove(REQ)
    local id
    local ok, result = pcall(function()
      local q = decode(text)
      id = q.id
      if not cmd[q.cmd] then error('Unknown command ' .. tostring(q.cmd), 0) end
      return cmd[q.cmd](q.args or {})
    end)
    local answer = ok and encode({ id = id, result = result }) or encode({ id = id, error = tostring(result):gsub('^.-%.lua:%d+: ', '') .. '' })
    alive() -- A render can take minutes.
    local f = io.open(TMP, 'wb')
    if f then f:write(answer) f:close() os.remove(RES) os.rename(TMP, RES) end
  end
  r.defer(tick)
end
os.remove(REQ) os.remove(RES)
-- After a script restart, keep counting above the steps already in the undo history.
counter = math.max(serial(r.Undo_CanUndo2(0)) or 0, serial(r.Undo_CanRedo2(0)) or 0)
if r.atexit then r.atexit(function() os.remove(ALIVE) end) end
if MOONMIX_TEST then MOONMIX_TEST.tick = tick MOONMIX_TEST.cmd = cmd else tick() end
