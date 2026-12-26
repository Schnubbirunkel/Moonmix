local r = reaper
local f = io.open('/tmp/probe.txt', 'w')
local function p(...) local t = { ... } for i = 1, select('#', ...) do t[i] = tostring(t[i]) end f:write(table.concat(t, ' | ') .. '\n') f:flush() end
local function peak(name)
  local item = r.GetTrackMediaItem(r.GetTrack(0, 0), 0)
  local take = r.GetActiveTake(item)
  local acc = r.CreateTakeAudioAccessor(take)
  local buf = r.new_array(2000) buf.clear()
  local got = r.GetAudioAccessorSamples(acc, 48000, 1, 1, 1000, buf)
  r.DestroyAudioAccessor(acc)
  local max = 0 for _, v in ipairs(buf.table(1, 1000)) do max = math.max(max, math.abs(v)) end
  local src = r.GetMediaItemTake_Source(take)
  p(name, 'accessor', got, 'peak', max, 'length', r.GetMediaSourceLength(src), 'rate', r.GetMediaSourceSampleRate(src), 'type', r.GetMediaSourceType(src, ''), 'undo', r.Undo_CanUndo2(0))
end
p('config', r.get_config_var_string('offlineinact'))
local t0, last, n = r.time_precise(), 0, 0
local function go()
  local t = r.time_precise() - t0
  if t - last > 1.5 then last = t n = n + 1
    if n == 1 then peak('start')
    elseif n == 7 then peak('in background')
    elseif n == 8 then r.Main_OnCommand(40101, 0) peak('after 40101')
    elseif n == 10 then peak('later')
    elseif n == 11 then r.Main_OnCommand(40100, 0) peak('after 40100')
    elseif n == 12 then r.Main_OnCommand(40101, 0) peak('after 40101')
    p('names', r.kbd_getTextFromCmd and r.kbd_getTextFromCmd(40100, 0), r.kbd_getTextFromCmd and r.kbd_getTextFromCmd(40101, 0), r.kbd_getTextFromCmd and r.kbd_getTextFromCmd(42230, 0))
    f:close() os.rename('/tmp/probe.txt', '/tmp/probe-done.txt') return end
  end
  r.defer(go)
end
go()
