export const desktopModel = 'bs-roformer-sw-6-v1';
export const mobileModel = 'htdemucs-6s-3.9-v1';

// 휴대폰도 PC 모델을 기본으로 쓴다. 저메모리 모델은 직접 고를 때만 쓴다.
export function preferredModel(device,choice) {
  return choice===mobileModel ? mobileModel : desktopModel;
}
