'use strict';

(async () => {
  const api = window.arp;
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const STATE = { stopped: 'off', starting: 'starting', running: 'running', stopping: 'shutting down' };
  const ARCH = { x86_64: 'PC (x86-64)', aarch64: 'ARM64' };

  $('min').addEventListener('click', () => api.window('minimize'));
  $('close').addEventListener('click', () => api.window('close'));
  api.onWindow((w) => body.classList.toggle('inactive', !w.focused));

  let fitted = 0;
  new ResizeObserver(() => {
    const height = Math.ceil(body.getBoundingClientRect().height);
    if (height === fitted) return;
    fitted = height;
    api.fit(height);
  }).observe(body);

  let vms = await api.state();
  // the form makes a new vm, or changes the one named here. before is what it showed when it opened
  let editing = null;
  let before = null;
  const list = window.listbox($('vm-list'), buttons, (id) => openVm(id));
  const current = () => vms.vms.find((vm) => vm.id === list.selected);

  function message(text) {
    $('vm-message-text').textContent = text || '';
    $('vm-message').hidden = !text;
  }

  function buttons() {
    const vm = current();
    const busy = !$('vm-form').hidden;
    $('vm-new').disabled = !vms.available || busy;
    // what a vm is made of only changes while it is off
    $('vm-settings').disabled = !vm || vm.state !== 'stopped' || busy;
    $('vm-settings').title = vm && vm.state !== 'stopped' ? 'Shut it down to change its settings' : '';
    $('vm-open').disabled = !vm || vm.state === 'stopping';
    $('vm-remove').disabled = !vm || vm.state !== 'stopped';
    const power = $('vm-power');
    power.disabled = !vm || vm.state === 'starting';
    power.textContent = !vm || vm.state === 'stopped' ? 'Start' : vm.state === 'stopping' ? 'Turn off' : vm.state === 'starting' ? 'Starting' : 'Shut down';
  }

  // a guest built like this computer runs at full speed, the other kind is emulated.
  // the choice only shows when the qemu here can do both
  function processors() {
    const archs = vms.archs || [];
    const pick = $('vm-arch');
    const chosen = pick.value;
    pick.replaceChildren(
      ...archs.map((arch) => {
        const option = document.createElement('option');
        option.value = arch;
        option.textContent = `${ARCH[arch] || arch} - ${arch === vms.hostArch ? 'full speed on this computer' : 'emulated, much slower'}`;
        return option;
      }),
    );
    pick.value = archs.includes(chosen) ? chosen : vms.defaultArch;
    pick.hidden = $('vm-arch-label').hidden = archs.length < 2;
    // the kind of computer was decided when it was made
    pick.disabled = !!editing;
  }

  function render(next) {
    if (!!next.private !== !!vms.private) {
      message('');
      $('vm-iso').value = '';
      // an installer is written differently now, so the settings start over
      if (editing) closeForm();
    }
    vms = next;
    // the vm in the form was removed, or switched on from somewhere else
    const edited = vms.vms.find((vm) => vm.id === editing);
    if (editing && (!edited || edited.state !== 'stopped')) closeForm();
    $('vm-hint').textContent = vms.available
      ? 'Open them here, or from another computer like any desktop.'
      : 'This needs QEMU, which is not installed on this computer.';
    list.fill(
      vms.vms.map((vm) => ({
        id: vm.id,
        name: vm.name,
        state: (vm.error && vm.state === 'stopped' ? 'could not start' : STATE[vm.state]) + (vm.arch && vms.hostArch && vm.arch !== vms.hostArch ? ', emulated' : ''),
      })),
      vms.available ? 'No virtual machines yet. Press New to make one.' : 'Install QEMU from qemu.org, then open ARP again.',
    );
    processors();
    buttons();
  }

  async function call(promise) {
    message('');
    const result = await promise;
    if (result.vms) render(result.vms);
    if (!result.ok && !result.cancelled) message(result.text);
    return result;
  }

  async function openVm(id) {
    if (!id) return;
    message('');
    $('status').textContent = 'Opening…';
    const result = await api.open(id);
    $('status').textContent = 'Ready';
    if (!result.ok && !result.cancelled) message(result.text);
  }

  $('vm-open').addEventListener('click', () => openVm(list.selected));
  $('vm-power').addEventListener('click', () => {
    const vm = current();
    if (!vm) return;
    if (vm.state === 'stopped') call(api.start(vm.id));
    // a second press while it is shutting down pulls the plug
    else call(api.stop(vm.id, vm.state === 'stopping'));
  });
  $('vm-remove').addEventListener('click', () => {
    if (current()) call(api.remove(list.selected));
  });

  const typed = () => ({
    name: $('vm-name').value,
    arch: $('vm-arch').value,
    memory: Number($('vm-memory').value),
    cpus: Number($('vm-cpus').value),
    diskGb: Number($('vm-disk').value),
    iso: $('vm-iso').value,
  });

  function openForm(vm) {
    editing = vm ? vm.id : null;
    $('vm-form').reset();
    $('vm-form-title').textContent = vm ? `Settings for ${vm.name}` : 'New virtual machine';
    $('vm-create').textContent = vm ? 'Save' : 'Create';
    $('vm-note').hidden = !vm;
    $('vm-arch').value = vm ? vm.arch : vms.defaultArch;
    if (vm) {
      $('vm-name').value = vm.name;
      $('vm-memory').value = vm.memory;
      $('vm-cpus').value = vm.cpus;
      $('vm-disk').value = vm.diskGb || '';
      $('vm-iso').value = vm.iso;
    }
    processors();
    before = typed();
    message('');
    $('vm-form').hidden = false;
    buttons();
    $('vm-name').focus();
  }

  function closeForm() {
    editing = null;
    $('vm-form').hidden = true;
    buttons();
  }

  $('vm-new').addEventListener('click', () => openForm(null));
  $('vm-settings').addEventListener('click', () => {
    const vm = current();
    if (vm && vm.state === 'stopped') openForm(vm);
  });
  $('vm-cancel').addEventListener('click', closeForm);
  $('vm-browse').addEventListener('click', async () => {
    const file = await api.browse();
    if (file) $('vm-iso').value = file;
  });
  $('vm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const now = typed();
    // only what was changed is sent: a disk left alone is not touched, and an installer shown by its name is kept
    const changes = Object.fromEntries(Object.entries(now).filter(([key, value]) => key !== 'arch' && value !== before[key]));
    if (editing && !Object.keys(changes).length) return closeForm();
    $('vm-create').disabled = true;
    const result = await call(editing ? api.update(editing, changes) : api.create(now));
    $('vm-create').disabled = false;
    if (result.ok) closeForm();
  });

  api.onState(render);
  render(vms);
})();
