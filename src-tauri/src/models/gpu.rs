use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
    IDXGIAdapter1, IDXGIFactory6,
};

/// DXGI and llama.cpp use different device indices. Match by adapter name instead.
pub(super) fn preferred_adapter_name() -> Option<String> {
    // SAFETY: The bindings manage the returned COM interfaces and descriptor storage.
    unsafe {
        let factory: IDXGIFactory6 = CreateDXGIFactory1().ok()?;
        for index in 0.. {
            let adapter: IDXGIAdapter1 = factory
                .EnumAdapterByGpuPreference(index, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE)
                .ok()?;
            let desc = adapter.GetDesc1().ok()?;
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0 {
                let name = String::from_utf16_lossy(&desc.Description);
                return Some(name.trim_end_matches('\0').to_owned());
            }
        }
    }
    None
}
