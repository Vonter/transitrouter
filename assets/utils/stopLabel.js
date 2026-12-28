export default (stop) =>
  stop?.suffix ? `${stop.name} ${stop.suffix}` : stop?.name || '';
