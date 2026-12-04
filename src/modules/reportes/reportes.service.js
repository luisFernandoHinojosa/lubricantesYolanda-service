import { Op, fn, col, literal } from 'sequelize';
import db from '../../database/index.js';
import { METODOS_PAGO_VALIDOS } from '../../constants/business.constants.js';
import { BusinessRuleError } from '../../errors/AppError.js';
import {
    parseDateRange, getPeriodoAnterior, calcularVariacion,
    formatCurrency, porcentaje, getGroupByExpression, semanaDe
} from './reportes.helpers.js';

const {
    Venta, DetalleVenta, Compra, DetalleCompra, Movimiento, CategoriaMovimiento,
    Producto, Presentacion, Lote, StockDistribucion, KardexMovimiento,
    SesionCaja, Cliente, Empleado, Sucursal, Ubicacion, Categoria,
    Devolucion, DetalleDevolucion, PagoVenta,
    sequelize
} = db;

export const getReporteVentas = async (query = {}) => {
    const { desde, hasta, id_sucursal, id_empleado, metodo_pago } = query;
    const page = parseInt(query.page, 10) || 1;
    const perPage = parseInt(query.limit || query.perPage, 10) || 15;
    const offset = (page - 1) * perPage;

    const { start, end } = parseDateRange(desde, hasta);

    const where = { createdAt: { [Op.between]: [start, end] } };
    if (id_sucursal) where.id_sucursal = id_sucursal;
    if (id_empleado) where.id_empleado = id_empleado;
    const whereVentaStats = { ...where };
    const includePagosStats = {
        model: PagoVenta,
        as: 'pagos',
        attributes: ['metodo_pago', 'monto'],
        ...(metodo_pago ? { where: { metodo_pago } } : {})
    };

    const stats = await Venta.findAll({
        where: whereVentaStats,
        attributes: [
            'id', 'esta_activo', 'subtotal', 'monto_descuento_global', 'total', 'cambio_entregado'
        ],
        include: [includePagosStats]
    });

    const devoluciones = await Devolucion.findAll({
        where: { createdAt: { [Op.between]: [start, end] }, estado: 'COMPLETADA', esta_activo: true },
        include: [{ model: Venta, as: 'venta_original', where: { ...where, esta_activo: true }, attributes: [] }],
        attributes: [
            'tipo',
            [fn('SUM', col('monto_devuelto')), 'total_devuelto'],
            [fn('SUM', col('monto_diferencia')), 'total_diferencia']
        ],
        group: ['tipo'],
        raw: true,
    });

    const productsCount = await DetalleVenta.sum('cantidad', {
        include: [{ model: Venta, as: 'venta', where: { ...where, esta_activo: true }, attributes: [] }]
    });

    let totalReceipts = 0;
    let activeSubtotal = 0;
    let activeDiscount = 0;
    let activeTotal = 0;
    let cancelledAmount = 0;
    const paymentMethods = Object.fromEntries(
        METODOS_PAGO_VALIDOS.map((m) => [m, { total: 0, cantidad: 0 }])
    );

    stats.forEach(v => {
        totalReceipts++;

        if (v.esta_activo) {
            activeSubtotal += parseFloat(v.subtotal);
            activeDiscount += parseFloat(v.monto_descuento_global);
            activeTotal += parseFloat(v.total);

            if (v.pagos) {
                let cambioAplicado = false;
                v.pagos.forEach(p => {
                    const monto = parseFloat(p.monto);
                    if (!paymentMethods[p.metodo_pago]) {
                        paymentMethods[p.metodo_pago] = { total: 0, cantidad: 0 };
                    }
                    paymentMethods[p.metodo_pago].cantidad++;
                    
                    let montoFinal = monto;
                    if (p.metodo_pago === 'EFECTIVO' && !cambioAplicado) {
                        montoFinal -= parseFloat(v.cambio_entregado || 0);
                        cambioAplicado = true;
                    }
                    paymentMethods[p.metodo_pago].total += montoFinal;
                });
            }
        } else {
            cancelledAmount += parseFloat(v.total);
        }
    });

    let returnedAmount = 0;
    let exchangeDifference = 0;

    devoluciones.forEach(d => {
        if (d.tipo === 'DEVOLUCION') {
            returnedAmount += parseFloat(d.total_devuelto || 0);
        } else if (d.tipo === 'CAMBIO') {
            exchangeDifference += parseFloat(d.total_diferencia || 0);
        }
    });

    const netTotal = activeTotal - returnedAmount + exchangeDifference;

    const summary = {
        receipts: totalReceipts,
        products: productsCount || 0,
        subtotal: parseFloat(activeSubtotal.toFixed(2)),
        discount: parseFloat(activeDiscount.toFixed(2)),
        returnedAmount: parseFloat(returnedAmount.toFixed(2)),
        exchangeDifference: parseFloat(exchangeDifference.toFixed(2)),
        cancelledAmount: parseFloat(cancelledAmount.toFixed(2)),
        netTotal: parseFloat(netTotal.toFixed(2)),
        paymentMethods
    };

    // 2. Fetch paginated receipts
    const { count, rows: ventas } = await Venta.findAndCountAll({
        where,
        limit: perPage,
        offset,
        order: [['createdAt', 'DESC']],
        distinct: true,
        include: [
            { model: PagoVenta, as: 'pagos', attributes: ['metodo_pago', 'monto'], ...(metodo_pago ? { where: { metodo_pago } } : {}) },
            { model: Cliente, as: 'cliente', attributes: ['id', 'nombre', 'apellido_paterno'] },
            { model: Empleado, as: 'cajero', attributes: ['id', 'nombre', 'apellido_paterno'] },
            {
                model: DetalleVenta,
                as: 'detalles',
                include: [{ model: Producto, as: 'producto', attributes: ['id', 'codigo_barras', 'nombre_comercial'] }]
            },
            {
                model: Devolucion,
                as: 'devoluciones',
                where: { estado: 'COMPLETADA', esta_activo: true },
                required: false,
                include: [
                    {
                        model: DetalleDevolucion,
                        as: 'detalles',
                        include: [
                            { model: Producto, as: 'producto_original', attributes: ['id', 'codigo_barras', 'nombre_comercial'] },
                            { model: Producto, as: 'producto_nuevo', attributes: ['id', 'codigo_barras', 'nombre_comercial'] }
                        ]
                    }
                ]
            }
        ]
    });

    const receipts = ventas.map(v => {
        const isCancelled = !v.esta_activo;
        const status = isCancelled ? 'CANCELLED' : 'COMPLETED';

        let net = parseFloat(v.total);
        let retAmt = 0;
        let exchDiff = 0;

        let items = v.detalles.map(d => ({
            id: d.id,
            id_original: d.id,
            productId: d.producto?.id,
            code: d.producto?.codigo_barras,
            name: d.producto?.nombre_comercial,
            quantity: parseFloat(d.cantidad),
            unitPrice: parseFloat(d.precio_unitario),
            total: parseFloat(d.subtotal),
            movement: 'SALE',
            referenceReceipt: null
        }));

        if (v.devoluciones) {
            v.devoluciones.forEach(dev => {
                if (dev.tipo === 'DEVOLUCION') {
                    retAmt += parseFloat(dev.monto_devuelto);
                    if (!isCancelled) net -= parseFloat(dev.monto_devuelto);

                    dev.detalles.forEach(dd => {
                        // Restar del original
                        const origIndex = items.findIndex(i => i.id_original === dd.id_detalle_venta && i.movement === 'SALE');
                        if (origIndex !== -1) {
                            items[origIndex].quantity -= parseFloat(dd.cantidad_devuelta);
                            items[origIndex].total -= parseFloat(dd.subtotal_devuelto);
                            if (items[origIndex].quantity <= 0) {
                                items.splice(origIndex, 1);
                            }
                        }

                        items.push({
                            id: dd.id + '-ret',
                            productId: dd.producto_original?.id,
                            code: dd.producto_original?.codigo_barras,
                            name: dd.producto_original?.nombre_comercial,
                            quantity: parseFloat(dd.cantidad_devuelta),
                            unitPrice: parseFloat(dd.precio_original),
                            total: -parseFloat(dd.subtotal_devuelto),
                            movement: 'RETURN',
                            referenceReceipt: dev.numero_devolucion
                        });
                    });
                } else if (dev.tipo === 'CAMBIO') {
                    exchDiff += parseFloat(dev.monto_diferencia);
                    if (!isCancelled) net += parseFloat(dev.monto_diferencia);

                    dev.detalles.forEach(dd => {
                        // Restar del original
                        const origIndex = items.findIndex(i => i.id_original === dd.id_detalle_venta && i.movement === 'SALE');
                        if (origIndex !== -1) {
                            items[origIndex].quantity -= parseFloat(dd.cantidad_devuelta);
                            items[origIndex].total -= parseFloat(dd.subtotal_devuelto);
                            if (items[origIndex].quantity <= 0) {
                                items.splice(origIndex, 1);
                            }
                        }

                        // Returned product part of the exchange
                        items.push({
                            id: dd.id + '-ret',
                            productId: dd.producto_original?.id,
                            code: dd.producto_original?.codigo_barras,
                            name: dd.producto_original?.nombre_comercial,
                            quantity: parseFloat(dd.cantidad_devuelta),
                            unitPrice: parseFloat(dd.precio_original),
                            total: -parseFloat(dd.subtotal_devuelto),
                            movement: 'RETURN',
                            referenceReceipt: dev.numero_devolucion
                        });

                        // New product part of the exchange
                        if (dd.id_producto_nuevo) {
                            items.push({
                                id: dd.id + '-new',
                                productId: dd.producto_nuevo?.id,
                                code: dd.producto_nuevo?.codigo_barras,
                                name: dd.producto_nuevo?.nombre_comercial,
                                quantity: parseFloat(dd.cantidad_nueva),
                                unitPrice: parseFloat(dd.precio_nuevo),
                                total: parseFloat(dd.subtotal_nuevo),
                                movement: 'EXCHANGE_IN',
                                referenceReceipt: dev.numero_devolucion
                            });
                        }
                    });
                }
            });
        }

        return {
            id: v.id,
            number: v.numero_comprobante,
            date: v.createdAt,
            status,
            paymentMethod: v.pagos ? v.pagos.map(p => p.metodo_pago).join(', ') : null,
            customer: v.cliente ? {
                id: v.cliente.id,
                name: `${v.cliente.nombre} ${v.cliente.apellido_paterno || ''}`.trim()
            } : null,
            seller: v.cajero ? {
                id: v.cajero.id,
                name: `${v.cajero.nombre} ${v.cajero.apellido_paterno || ''}`.trim()
            } : null,
            subtotal: parseFloat(v.subtotal),
            discount: parseFloat(v.monto_descuento_global),
            returnedAmount: retAmt,
            exchangeDifference: exchDiff,
            netTotal: isCancelled ? 0 : net,
            items: items
        };
    });

    const totalPages = Math.ceil(count / perPage);

    return {
        summary,
        receipts,
        total: count,
        page,
        perPage,
        totalPages
    };
};


export const getReporteCompras = async (query = {}) => {
    const { desde, hasta, id_sucursal, id_proveedor, estado_pago } = query;
    const { start, end } = parseDateRange(desde, hasta);

    const where = { fecha_compra: { [Op.between]: [start, end] } };
    if (id_sucursal) where.id_sucursal = id_sucursal;
    if (id_proveedor) where.id_proveedor = id_proveedor;
    if (estado_pago) where.estado_pago = estado_pago;

    const stats = await Compra.findOne({
        where,
        attributes: [
            [fn('SUM', col('Compra.total')), 'total_compras'],
            [fn('COUNT', col('Compra.id')), 'cantidad_compras'],
            [fn('AVG', col('Compra.total')), 'compra_promedio'],
        ],
        raw: true,
    });

    const pendientes = await Compra.findOne({
        where: { ...where, estado_pago: { [Op.in]: ['PENDIENTE', 'PAGADO_PARCIAL'] } },
        attributes: [[fn('SUM', col('Compra.total')), 'pendientes_pago']],
        raw: true,
    });

    const resumen = {
        total_compras: formatCurrency(stats.total_compras),
        cantidad_compras: parseInt(stats.cantidad_compras) || 0,
        compra_promedio: formatCurrency(stats.compra_promedio),
        pendientes_pago: formatCurrency(pendientes?.pendientes_pago),
    };

    const porProveedor = await Compra.findAll({
        where,
        attributes: ['id_proveedor', [fn('SUM', col('Compra.total')), 'total'], [fn('COUNT', col('Compra.id')), 'cantidad']],
        include: [{ model: db.Proveedor, as: 'proveedor', attributes: ['nombre', 'razon_social'] }],
        group: ['id_proveedor', 'proveedor.id', 'proveedor.nombre', 'proveedor.razon_social'],
        order: [[literal('total'), 'DESC']],
        raw: true,
    });

    const por_proveedor = porProveedor.map(r => ({
        proveedor: r['proveedor.razon_social'] || r['proveedor.nombre'],
        total: formatCurrency(r.total),
        cantidad: parseInt(r.cantidad),
        porcentaje: porcentaje(parseFloat(r.total), resumen.total_compras),
    }));

    const porEstado = await Compra.findAll({
        where,
        attributes: ['estado_pago', [fn('SUM', col('Compra.total')), 'total'], [fn('COUNT', col('Compra.id')), 'cantidad']],
        group: ['estado_pago'],
        raw: true,
    });

    const por_estado_pago = {};
    porEstado.forEach(r => {
        por_estado_pago[r.estado_pago] = { total: formatCurrency(r.total), cantidad: parseInt(r.cantidad) };
    });

    const serieRows = await Compra.findAll({
        where,
        attributes: [
            [fn('DATE', col('Compra.fecha_compra')), 'fecha'],
            [fn('SUM', col('Compra.total')), 'total'],
            [fn('COUNT', col('Compra.id')), 'cantidad'],
        ],
        group: [literal('"fecha"')],
        order: [[literal('"fecha"'), 'ASC']],
        raw: true,
    });

    const serie_temporal = serieRows.map(r => ({
        fecha: r.fecha, total: formatCurrency(r.total), cantidad: parseInt(r.cantidad),
    }));

    const topProductos = await DetalleCompra.findAll({
        attributes: [
            'id_producto',
            [fn('SUM', col('DetalleCompra.cantidad')), 'cantidad_total'],
            [fn('SUM', col('subtotal')), 'costo_total'],
        ],
        include: [
            { model: Compra, as: 'compra', where, attributes: [] },
            { model: Producto, as: 'producto', attributes: ['nombre_comercial'] },
        ],
        group: ['id_producto', 'producto.id', 'producto.nombre_comercial'],
        order: [[literal('"cantidad_total"'), 'DESC']],
        limit: 10,
        raw: true,
    });

    const productos_mas_comprados = topProductos.map(r => ({
        producto: r['producto.nombre_comercial'],
        cantidad_total: formatCurrency(r.cantidad_total),
        costo_total: formatCurrency(r.costo_total),
    }));

    return { resumen, por_proveedor, por_estado_pago, serie_temporal, productos_mas_comprados };
};

export const getReporteInventario = async (query = {}) => {
    const { id_sucursal, id_categoria, estado, solo_vencimiento_proximo } = query;

    const stockInclude = [
        {
            model: Lote, as: 'lote', required: true,
            attributes: ['id', 'codigo_lote', 'costo_compra_unitario', 'fecha_vencimiento', 'fecha_ingreso'],
            include: [{
                model: Producto, as: 'producto', required: true,
                attributes: ['id', 'nombre_comercial', 'stock_minimo', 'id_categoria', 'esta_activo'],
                where: { esta_activo: true },
                ...(id_categoria ? { where: { esta_activo: true, id_categoria } } : {}),
                include: [{ model: Categoria, as: 'categoria', attributes: ['id', 'nombre'] }],
            }],
        },
    ];

    if (id_sucursal) {
        stockInclude.push({
            model: Ubicacion, as: 'ubicacion', required: true,
            where: { id_sucursal },
            attributes: ['id', 'nombre'],
        });
    } else {
        stockInclude.push({ model: Ubicacion, as: 'ubicacion', attributes: ['id', 'nombre'] });
    }

    const allStock = await StockDistribucion.findAll({ include: stockInclude });

    const productoMap = {};
    let valorTotalCosto = 0, valorTotalVenta = 0;

    allStock.forEach(s => {
        const cant = parseFloat(s.cantidad_actual);
        const costo = parseFloat(s.lote?.costo_compra_unitario || 0);
        const precio = parseFloat(s.lote?.precio_venta_sugerido || 0);
        const prod = s.lote?.producto;
        if (!prod) return;

        const valCosto = cant * costo;
        const valVenta = cant * precio;
        valorTotalCosto += valCosto;
        valorTotalVenta += valVenta;

        if (!productoMap[prod.id]) {
            productoMap[prod.id] = {
                id: prod.id,
                nombre: prod.nombre_comercial,
                categoria: prod.categoria?.nombre || 'Sin categoría',
                stock_minimo: parseFloat(prod.stock_minimo),
                stock_actual: 0,
                valor_costo: 0,
                valor_venta: 0,
            };
        }
        productoMap[prod.id].stock_actual += cant;
        productoMap[prod.id].valor_costo += valCosto;
        productoMap[prod.id].valor_venta += valVenta;
    });

    const productos = Object.values(productoMap);
    const totalActivos = productos.length;
    const stockCritico = productos.filter(p => p.stock_actual <= p.stock_minimo && p.stock_actual > 0);
    const sinStock = productos.filter(p => p.stock_actual <= 0);

    const hoy = new Date();
    const en30 = new Date(hoy.getTime() + 30 * 24 * 60 * 60 * 1000);
    const lotesPorVencer = await Lote.findAll({
        where: { fecha_vencimiento: { [Op.between]: [hoy, en30] } },
        include: [{ model: Producto, as: 'producto', attributes: ['nombre_comercial'] }],
        order: [['fecha_vencimiento', 'ASC']],
        limit: 20,
    });

    const catMap = {};
    productos.forEach(p => {
        if (!catMap[p.categoria]) catMap[p.categoria] = { productos: 0, valor_costo: 0, valor_venta: 0 };
        catMap[p.categoria].productos++;
        catMap[p.categoria].valor_costo += p.valor_costo;
        catMap[p.categoria].valor_venta += p.valor_venta;
    });

    const resumen = {
        total_productos_activos: totalActivos,
        valor_total_costo: formatCurrency(valorTotalCosto),
        valor_total_venta: formatCurrency(valorTotalVenta),
        margen_bruto_potencial: formatCurrency(valorTotalVenta - valorTotalCosto),
        porcentaje_margen: porcentaje(valorTotalVenta - valorTotalCosto, valorTotalVenta),
        productos_stock_critico: stockCritico.length,
        productos_sin_stock: sinStock.length,
        lotes_por_vencer_30dias: lotesPorVencer.length,
    };

    return {
        resumen,
        por_categoria: Object.entries(catMap).map(([cat, v]) => ({
            categoria: cat, ...v, valor_costo: formatCurrency(v.valor_costo), valor_venta: formatCurrency(v.valor_venta),
        })),
        stock_critico: stockCritico.map(p => ({
            producto: p.nombre, stock_actual: formatCurrency(p.stock_actual),
            stock_minimo: p.stock_minimo, deficit: p.stock_minimo - p.stock_actual,
        })),
        proximos_vencimientos: lotesPorVencer.map(l => ({
            producto: l.producto?.nombre_comercial, lote: l.codigo_lote,
            fecha_vencimiento: l.fecha_vencimiento, cantidad_restante: l.id,
        })),
    };
};

export const getReporteFinanciero = async (query = {}) => {
    const { desde, hasta, id_sucursal } = query;
    const { start, end } = parseDateRange(desde, hasta);

    const whereVentas = { createdAt: { [Op.between]: [start, end] } };
    if (id_sucursal) whereVentas.id_sucursal = id_sucursal;

    const ventasAgg = await Venta.findOne({
        where: whereVentas,
        attributes: [
            [fn('SUM', col('Venta.total')), 'ventas_netas'],
            [fn('SUM', col('Venta.subtotal')), 'ventas_brutas'],
            [fn('SUM', col('Venta.monto_descuento_global')), 'descuentos'],
        ],
        raw: true,
    });

    const ventasBrutas = formatCurrency(ventasAgg?.ventas_brutas);
    const descuentos = formatCurrency(ventasAgg?.descuentos);
    const ventasNetas = formatCurrency(ventasAgg?.ventas_netas);

    const whereMovI = { tipo: 'INGRESO', esta_activo: true, fecha: { [Op.between]: [start, end] } };
    if (id_sucursal) whereMovI.sucursalId = id_sucursal;
    const otrosIngAgg = await Movimiento.findOne({
        where: whereMovI,
        attributes: [[fn('SUM', col('Movimiento.monto')), 'total']],
        raw: true,
    });
    const otrosIngresos = formatCurrency(otrosIngAgg?.total);
    const totalIngresos = formatCurrency(ventasNetas + otrosIngresos);

    const cogsResult = await sequelize.query(`
        SELECT COALESCE(SUM(
            dv."cantidad" * dv."factor_aplicado" * l."costo_compra_unitario"
        ), 0) AS cogs
        FROM "Detalle_Ventas" dv
        JOIN "Ventas" v ON v."id" = dv."id_venta"
        JOIN "KardexMovimientos" km ON km."observacion" LIKE '%' || v."numero_comprobante" || '%'
            AND km."tipo_movimiento" = 'VENTA'
        JOIN "Lotes" l ON l."id" = km."id_lote"
        WHERE v."createdAt" BETWEEN :start AND :end
        ${id_sucursal ? 'AND v."id_sucursal" = :id_sucursal' : ''}
    `, {
        replacements: { start, end, ...(id_sucursal ? { id_sucursal } : {}) },
        type: sequelize.QueryTypes.SELECT,
    });

    let cogs = parseFloat(cogsResult?.[0]?.cogs || 0);
    if (cogs === 0) {
        const ventasDetalle = await DetalleVenta.findAll({
            include: [{ model: Venta, as: 'venta', where: whereVentas, attributes: [] }],
            attributes: ['id_producto', 'cantidad', 'factor_aplicado'],
            raw: true,
        });
        for (const det of ventasDetalle) {
            const lote = await Lote.findOne({
                where: { id_producto: det.id_producto },
                order: [['fecha_ingreso', 'ASC']],
                attributes: ['costo_compra_unitario'],
            });
            if (lote) {
                cogs += parseFloat(det.cantidad) * parseFloat(det.factor_aplicado) * parseFloat(lote.costo_compra_unitario);
            }
        }
    }
    cogs = formatCurrency(cogs);
    const utilidadBruta = formatCurrency(totalIngresos - cogs);

    const whereMovE = { tipo: 'EGRESO', esta_activo: true, fecha: { [Op.between]: [start, end] } };
    if (id_sucursal) whereMovE.sucursalId = id_sucursal;

    const gastosRows = await Movimiento.findAll({
        where: whereMovE,
        attributes: ['categoriaMovimientoId', [fn('SUM', col('Movimiento.monto')), 'total']],
        include: [{ model: CategoriaMovimiento, as: 'categoria_movimiento', attributes: ['nombre'] }],
        group: ['categoriaMovimientoId', 'categoria_movimiento.id', 'categoria_movimiento.nombre'],
        raw: true,
    });

    const gastosPorCat = gastosRows.map(r => ({
        categoria: r['categoria_movimiento.nombre'],
        monto: formatCurrency(r.total),
    }));
    const totalGastosOp = gastosPorCat.reduce((acc, g) => acc + g.monto, 0);

    const empleadosWhere = { esta_activo: true };
    const nomina = await Empleado.findOne({
        where: empleadosWhere,
        attributes: [[fn('SUM', col('salario_base')), 'total_salarios']],
        raw: true,
    });
    const costaNominaMensual = formatCurrency(nomina?.total_salarios);

    const utilidadOperativa = formatCurrency(utilidadBruta - totalGastosOp);

    const ventasFinanciero = await Venta.findAll({
        where: whereVentas,
        attributes: ['id', 'cambio_entregado'],
        include: [{ model: PagoVenta, as: 'pagos', attributes: ['metodo_pago', 'monto'] }]
    });

    const flujoEgresos = await Movimiento.findAll({
        where: whereMovE,
        attributes: ['tipoPago', [fn('SUM', col('Movimiento.monto')), 'total']],
        group: ['tipoPago'], raw: true,
    });

    const flujoCaja = Object.fromEntries(
        METODOS_PAGO_VALIDOS.map((m) => [m, { ingresos: 0, egresos: 0 }])
    );
    ventasFinanciero.forEach(v => {
        if (v.pagos) {
            let cambioAplicado = false;
            v.pagos.forEach(p => {
                if (!flujoCaja[p.metodo_pago]) flujoCaja[p.metodo_pago] = { ingresos: 0, egresos: 0 };
                let monto = parseFloat(p.monto);
                if (p.metodo_pago === 'EFECTIVO' && !cambioAplicado) {
                    monto -= parseFloat(v.cambio_entregado || 0);
                    cambioAplicado = true;
                }
                flujoCaja[p.metodo_pago].ingresos += monto;
            });
        }
    });
    
    Object.keys(flujoCaja).forEach(k => {
        flujoCaja[k].ingresos = formatCurrency(flujoCaja[k].ingresos);
    });
    flujoEgresos.forEach(r => {
        const key = r.tipoPago;
        if (!flujoCaja[key]) flujoCaja[key] = { ingresos: 0, egresos: 0 };
        flujoCaja[key].egresos = formatCurrency(r.total);
    });
    Object.keys(flujoCaja).forEach(k => {
        flujoCaja[k].neto = formatCurrency(flujoCaja[k].ingresos - flujoCaja[k].egresos);
    });

    const serieMensual = await Venta.findAll({
        where: whereVentas,
        attributes: [
            [fn('DATE_TRUNC', 'month', col('createdAt')), 'mes'],
            [fn('SUM', col('Venta.total')), 'ingresos'],
        ],
        group: [literal('"mes"')],
        order: [[literal('"mes"'), 'ASC']],
        raw: true,
    });

    return {
        estado_resultados: {
            ingresos: {
                ventas_brutas: ventasBrutas,
                descuentos_otorgados: descuentos,
                ventas_netas: ventasNetas,
                otros_ingresos: otrosIngresos,
                total_ingresos: totalIngresos,
            },
            costos: { costo_mercaderia_vendida: cogs, total_costos: cogs },
            utilidad_bruta: utilidadBruta,
            margen_bruto_porcentaje: porcentaje(utilidadBruta, totalIngresos),
            gastos_operativos: { por_categoria: gastosPorCat, total_gastos_operativos: formatCurrency(totalGastosOp) },
            utilidad_operativa: utilidadOperativa,
            margen_operativo_porcentaje: porcentaje(utilidadOperativa, totalIngresos),
            costo_nomina_mensual: costaNominaMensual,
        },
        flujo_caja: {
            por_metodo_pago: flujoCaja,
            total_ingresado: totalIngresos,
            total_egresado: formatCurrency(cogs + totalGastosOp),
            flujo_neto: utilidadOperativa,
        },
        serie_temporal_mensual: serieMensual.map(r => ({ mes: r.mes, ingresos: formatCurrency(r.ingresos) })),
    };
};

export const getReporteSesionesCaja = async (query = {}) => {
    const { desde, hasta, id_sucursal, id_empleado } = query;
    const { start, end } = parseDateRange(desde, hasta);

    const where = { fecha_apertura: { [Op.between]: [start, end] } };
    if (id_sucursal) where.id_sucursal = id_sucursal;
    if (id_empleado) where.id_empleado = id_empleado;

    const sesiones = await SesionCaja.findAll({
        where,
        include: [
            { model: Empleado, as: 'empleado', attributes: ['id', 'nombre', 'apellido_paterno'] },
            { model: Sucursal, as: 'sucursal', attributes: ['id', 'nombre'] },
        ],
        order: [['fecha_apertura', 'DESC']],
    });

    let totalDiferencia = 0, sesionesConDif = 0, totalDuracionMs = 0, cerradas = 0;

    const detalle_sesiones = [];
    const empleadoMap = {};

    for (const s of sesiones) {
        const apertura = parseFloat(s.monto_apertura || 0);
        const teorico = parseFloat(s.monto_teorico || 0);
        const cierre = parseFloat(s.monto_cierre || 0);
        const diferencia = s.estado === 'CERRADA' ? formatCurrency(cierre - teorico) : null;

        if (diferencia !== null && diferencia !== 0) { sesionesConDif++; totalDiferencia += diferencia; }

        const ventaCount = await Venta.count({ where: { id_sesion_caja: s.id } });
        const ventaSum = await Venta.findOne({
            where: { id_sesion_caja: s.id },
            attributes: [[fn('SUM', col('Venta.total')), 'total']],
            raw: true,
        });

        let duracion = null;
        if (s.fecha_cierre && s.fecha_apertura) {
            duracion = formatCurrency((new Date(s.fecha_cierre) - new Date(s.fecha_apertura)) / 3600000);
            totalDuracionMs += (new Date(s.fecha_cierre) - new Date(s.fecha_apertura));
            cerradas++;
        }

        const empName = `${s.empleado?.nombre || ''} ${s.empleado?.apellido_paterno || ''}`.trim();

        detalle_sesiones.push({
            id: s.id,
            fecha: s.fecha_apertura,
            empleado: empName,
            sucursal: s.sucursal?.nombre,
            estado: s.estado,
            monto_apertura: apertura,
            monto_teorico: teorico,
            monto_cierre: cierre,
            diferencia,
            cantidad_ventas: ventaCount,
            total_ventas: formatCurrency(ventaSum?.total),
            duracion_horas: duracion,
        });

        if (!empleadoMap[s.id_empleado]) {
            empleadoMap[s.id_empleado] = { empleado: empName, sesiones: 0, total_ventas: 0, diferencia_acumulada: 0 };
        }
        empleadoMap[s.id_empleado].sesiones++;
        empleadoMap[s.id_empleado].total_ventas += formatCurrency(ventaSum?.total);
        if (diferencia !== null) empleadoMap[s.id_empleado].diferencia_acumulada += diferencia;
    }

    return {
        resumen: {
            total_sesiones: sesiones.length,
            sesiones_con_diferencia: sesionesConDif,
            diferencia_total_acumulada: formatCurrency(totalDiferencia),
            promedio_duracion_horas: cerradas > 0 ? formatCurrency(totalDuracionMs / cerradas / 3600000) : 0,
        },
        por_empleado: Object.values(empleadoMap).map(e => ({
            ...e,
            total_ventas: formatCurrency(e.total_ventas),
            diferencia_acumulada: formatCurrency(e.diferencia_acumulada),
        })),
        detalle_sesiones,
    };
};

export const getReporteProductos = async (query = {}) => {
    const { desde, hasta, id_sucursal, id_categoria, top_n = 20 } = query;
    const { start, end } = parseDateRange(desde, hasta);
    const whereVenta = { createdAt: { [Op.between]: [start, end] } };
    if (id_sucursal) whereVenta.id_sucursal = id_sucursal;

    const topVendidos = await DetalleVenta.findAll({
        attributes: [
            'id_producto',
            [fn('SUM', col('DetalleVenta.cantidad')), 'cantidad_vendida'],
            [fn('SUM', col('DetalleVenta.subtotal')), 'ingresos'],
        ],
        include: [
            { model: Venta, as: 'venta', where: whereVenta, attributes: [] },
            {
                model: Producto, as: 'producto',
                attributes: ['nombre_comercial', 'id_categoria'],
                ...(id_categoria ? { where: { id_categoria } } : {}),
            },
        ],
        group: ['id_producto', 'producto.id', 'producto.nombre_comercial', 'producto.id_categoria'],
        order: [[literal('"ingresos"'), 'DESC']],
        limit: parseInt(top_n),
        raw: true,
    });

    const mas_vendidos = [];
    for (const r of topVendidos) {
        const lote = await Lote.findOne({
            where: { id_producto: r.id_producto },
            order: [['fecha_ingreso', 'DESC']],
            attributes: ['costo_compra_unitario'],
        });
        const costo = parseFloat(lote?.costo_compra_unitario || 0);
        const cantVendida = parseFloat(r.cantidad_vendida);
        const ingresos = parseFloat(r.ingresos);
        const costoTotal = costo * cantVendida;
        const margen = ingresos - costoTotal;

        mas_vendidos.push({
            producto: r['producto.nombre_comercial'],
            cantidad_vendida: formatCurrency(cantVendida),
            ingresos: formatCurrency(ingresos),
            margen: formatCurrency(margen),
            margen_porcentaje: porcentaje(margen, ingresos),
        });
    }

    const menosVendidos = await DetalleVenta.findAll({
        attributes: [
            'id_producto',
            [fn('SUM', col('DetalleVenta.cantidad')), 'cantidad_vendida'],
            [fn('SUM', col('DetalleVenta.subtotal')), 'ingresos'],
        ],
        include: [
            { model: Venta, as: 'venta', where: whereVenta, attributes: [] },
            { model: Producto, as: 'producto', attributes: ['nombre_comercial'] },
        ],
        group: ['id_producto', 'producto.id', 'producto.nombre_comercial'],
        order: [[literal('"ingresos"'), 'ASC']],
        limit: 10,
        raw: true,
    });

    const menos_vendidos = menosVendidos.map(r => ({
        producto: r['producto.nombre_comercial'],
        cantidad_vendida: formatCurrency(r.cantidad_vendida),
        ingresos: formatCurrency(r.ingresos),
    }));

    const productosConVenta = topVendidos.map(r => r.id_producto);
    const sinMovWhere = { esta_activo: true };
    if (id_categoria) sinMovWhere.id_categoria = id_categoria;

    const sinMov = await Producto.findAll({
        where: {
            ...sinMovWhere,
            ...(productosConVenta.length > 0 ? { id: { [Op.notIn]: productosConVenta } } : {}),
        },
        attributes: ['id', 'nombre_comercial'],
        limit: 20,
    });

    const sin_movimiento = sinMov.map(p => ({ producto: p.nombre_comercial, id: p.id }));

    const totalIngresos = mas_vendidos.reduce((acc, p) => acc + p.ingresos, 0);
    let acumulado = 0;
    const abc = { A: { productos: 0, porcentaje_ventas: 0 }, B: { productos: 0, porcentaje_ventas: 0 }, C: { productos: 0, porcentaje_ventas: 0 } };

    mas_vendidos.forEach(p => {
        acumulado += p.ingresos;
        const pctAcum = porcentaje(acumulado, totalIngresos);
        if (pctAcum <= 80) { abc.A.productos++; abc.A.porcentaje_ventas += porcentaje(p.ingresos, totalIngresos); }
        else if (pctAcum <= 95) { abc.B.productos++; abc.B.porcentaje_ventas += porcentaje(p.ingresos, totalIngresos); }
        else { abc.C.productos++; abc.C.porcentaje_ventas += porcentaje(p.ingresos, totalIngresos); }
    });

    abc.A.porcentaje_ventas = formatCurrency(abc.A.porcentaje_ventas);
    abc.B.porcentaje_ventas = formatCurrency(abc.B.porcentaje_ventas);
    abc.C.porcentaje_ventas = formatCurrency(abc.C.porcentaje_ventas);

    return { mas_vendidos, menos_vendidos, sin_movimiento, analisis_abc: abc };
};

export const getReporteClientes = async (query = {}) => {
    const { desde, hasta, top_n = 15, tipo_cliente } = query;
    const { start, end } = parseDateRange(desde, hasta);

    const whereVenta = { createdAt: { [Op.between]: [start, end] } };

    const clienteWhere = { esta_activo: true };
    if (tipo_cliente) clienteWhere.tipo_cliente = tipo_cliente;

    const totalActivos = await Cliente.count({ where: clienteWhere });
    const clientesNuevos = await Cliente.count({
        where: { ...clienteWhere, createdAt: { [Op.between]: [start, end] } },
    });
    const mayoristas = await Cliente.count({ where: { ...clienteWhere, tipo_cliente: 'MAY' } });
    const minoristas = await Cliente.count({ where: { ...clienteWhere, tipo_cliente: 'MIN' } });

    const topClientes = await Venta.findAll({
        where: whereVenta,
        attributes: [
            'id_cliente',
            [fn('SUM', col('Venta.total')), 'total_compras'],
            [fn('COUNT', col('Venta.id')), 'cantidad_ventas'],
        ],
        include: [{
            model: Cliente, as: 'cliente',
            attributes: ['nombre', 'apellido_paterno', 'ci', 'puntos', 'tipo_cliente'],
            ...(tipo_cliente ? { where: { tipo_cliente } } : {}),
        }],
        group: ['id_cliente', 'cliente.id', 'cliente.nombre', 'cliente.apellido_paterno', 'cliente.ci', 'cliente.puntos', 'cliente.tipo_cliente'],
        order: [[literal('"total_compras"'), 'DESC']],
        limit: parseInt(top_n),
        raw: true,
    });

    const top_clientes = topClientes.map(r => ({
        cliente: `${r['cliente.nombre']} ${r['cliente.apellido_paterno'] || ''}`.trim(),
        ci: r['cliente.ci'],
        tipo: r['cliente.tipo_cliente'],
        total_compras: formatCurrency(r.total_compras),
        cantidad_ventas: parseInt(r.cantidad_ventas),
        puntos: parseInt(r['cliente.puntos'] || 0),
    }));

    const recurrentes = await Venta.findAll({
        where: whereVenta,
        attributes: ['id_cliente', [fn('COUNT', col('Venta.id')), 'veces']],
        group: ['id_cliente'],
        having: literal('COUNT("Venta"."id") > 1'),
        raw: true,
    });

    return {
        resumen: {
            total_clientes_activos: totalActivos,
            clientes_nuevos_periodo: clientesNuevos,
            clientes_recurrentes: recurrentes.length,
            clientes_mayoristas: mayoristas,
            clientes_minoristas: minoristas,
        },
        top_clientes,
    };
};

export const getReporteEmpleados = async (query = {}) => {
    const { desde, hasta, id_sucursal } = query;
    const { start, end } = parseDateRange(desde, hasta);

    const empWhere = { esta_activo: true };
    const totalActivos = await Empleado.count({ where: empWhere });
    const nominaAgg = await Empleado.findOne({
        where: empWhere,
        attributes: [
            [fn('SUM', col('salario_base')), 'total_nomina'],
            [fn('AVG', col('salario_base')), 'promedio_salario'],
        ],
        raw: true,
    });

    const resumen = {
        total_empleados_activos: totalActivos,
        costo_nomina_mensual: formatCurrency(nominaAgg?.total_nomina),
        promedio_salario: formatCurrency(nominaAgg?.promedio_salario),
    };

    const whereVenta = { createdAt: { [Op.between]: [start, end] } };
    if (id_sucursal) whereVenta.id_sucursal = id_sucursal;

    const rendimiento = await Venta.findAll({
        where: whereVenta,
        attributes: [
            'id_empleado',
            [fn('SUM', col('Venta.total')), 'ventas_total'],
            [fn('COUNT', col('Venta.id')), 'cantidad_ventas'],
            [fn('AVG', col('Venta.total')), 'ticket_promedio'],
        ],
        include: [{ model: Empleado, as: 'cajero', attributes: ['nombre', 'apellido_paterno', 'cargo'] }],
        group: ['id_empleado', 'cajero.id', 'cajero.nombre', 'cajero.apellido_paterno', 'cajero.cargo'],
        order: [[literal('"ventas_total"'), 'DESC']],
        raw: true,
    });

    const rendimiento_ventas = rendimiento.map(r => ({
        empleado: `${r['cajero.nombre']} ${r['cajero.apellido_paterno'] || ''}`.trim(),
        cargo: r['cajero.cargo'] || 'N/A',
        ventas_total: formatCurrency(r.ventas_total),
        cantidad_ventas: parseInt(r.cantidad_ventas),
        ticket_promedio: formatCurrency(r.ticket_promedio),
    }));

    const productividad = [];
    for (const emp of rendimiento) {
        const sesionesCount = await SesionCaja.count({
            where: {
                id_empleado: emp.id_empleado,
                estado: 'CERRADA',
                fecha_apertura: { [Op.between]: [start, end] },
            },
        });

        const totalHoras = await SesionCaja.findAll({
            where: {
                id_empleado: emp.id_empleado,
                estado: 'CERRADA',
                fecha_apertura: { [Op.between]: [start, end] },
            },
            attributes: ['fecha_apertura', 'fecha_cierre'],
        });

        let horasTrabajadas = 0;
        totalHoras.forEach(s => {
            if (s.fecha_cierre && s.fecha_apertura) {
                horasTrabajadas += (new Date(s.fecha_cierre) - new Date(s.fecha_apertura)) / 3600000;
            }
        });

        productividad.push({
            empleado: `${emp['cajero.nombre']} ${emp['cajero.apellido_paterno'] || ''}`.trim(),
            sesiones_trabajadas: sesionesCount,
            horas_trabajadas: formatCurrency(horasTrabajadas),
            ventas_por_hora: horasTrabajadas > 0 ? formatCurrency(parseFloat(emp.ventas_total) / horasTrabajadas) : 0,
            ventas_por_sesion: sesionesCount > 0 ? formatCurrency(parseFloat(emp.ventas_total) / sesionesCount) : 0,
        });
    }

    return { resumen, rendimiento_ventas, productividad };
};

// ─── Arqueo semanal ──────────────────────────────────────────────────────────
// Inventario: el stock en una fecha pasada se reconstruye desde el stock actual
// restando los movimientos del kardex posteriores a esa fecha:
//   stock_final   = stock_actual − movimientos posteriores al fin del período
//   stock_inicial = stock_final  − movimientos dentro del período
// Así cada fila cumple:
//   inicial + ingresos − ventas + devoluciones + anulaciones ± ajustes ± traslados = final
// Las cantidades están en la unidad base del producto (el kardex guarda unidades base).
// ─────────────────────────────────────────────────────────────────────────────

const BUCKETS_ARQUEO = [
    'ingresos', 'ventas', 'devoluciones', 'anulaciones',
    'ajustes_positivos', 'ajustes_negativos', 'traslados_entrada', 'traslados_salida',
];

// Signo de cada bucket sobre el stock
const SIGNO_BUCKET = {
    ingresos: 1, ventas: -1, devoluciones: 1, anulaciones: 1,
    ajustes_positivos: 1, ajustes_negativos: -1, traslados_entrada: 1, traslados_salida: -1,
};

/**
 * Clasifica un grupo de movimientos del kardex en un bucket del arqueo, según el
 * alcance del reporte (una sucursal o todas). Devuelve null si no afecta al alcance.
 */
const clasificarMovimientoKardex = (m, id_sucursal) => {
    const enAlcance = (suc) => !id_sucursal || suc === id_sucursal;

    switch (m.tipo) {
        case 'INGRESO':
            return enAlcance(m.suc_destino) ? 'ingresos' : null;
        case 'VENTA':
            return enAlcance(m.suc_origen) ? 'ventas' : null;
        case 'DEVOLUCION':
            return enAlcance(m.suc_destino) ? 'devoluciones' : null;
        case 'ANULACION':
            return enAlcance(m.suc_destino) ? 'anulaciones' : null;
        case 'AJUSTE':
            // El ajuste negativo registra origen; el positivo, destino
            if (m.tiene_origen) return enAlcance(m.suc_origen) ? 'ajustes_negativos' : null;
            return enAlcance(m.suc_destino) ? 'ajustes_positivos' : null;
        case 'TRASLADO': {
            // Sin filtro de sucursal un traslado no cambia el stock total
            if (!id_sucursal) return null;
            const sale = m.suc_origen === id_sucursal;
            const entra = m.suc_destino === id_sucursal;
            if (sale === entra) return null;
            return entra ? 'traslados_entrada' : 'traslados_salida';
        }
        default:
            return null;
    }
};

const redondearCantidad = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

export const getReporteArqueoSemanal = async (query = {}) => {
    const { id_sucursal, id_categoria } = query;

    // Sin fechas → semana actual (lunes a domingo)
    const rango = (!query.desde && !query.hasta)
        ? semanaDe()
        : { desde: query.desde || query.hasta, hasta: query.hasta || query.desde };
    const { start, end } = parseDateRange(rango.desde, rango.hasta);

    if (start > end) {
        throw new BusinessRuleError('La fecha "desde" no puede ser posterior a la fecha "hasta".', 'RANGO_FECHAS_INVALIDO');
    }

    const filtroSucursal = id_sucursal ? 'AND u."id_sucursal" = :id_sucursal' : '';
    const replacements = { start, end, ...(id_sucursal ? { id_sucursal } : {}) };

    // ── 1. Stock actual por producto (y su valor al costo de cada lote) ───────
    const stockActualRows = await sequelize.query(`
        SELECT l."id_producto",
               SUM(sd."cantidad_actual") AS cantidad,
               SUM(sd."cantidad_actual" * COALESCE(l."costo_compra_unitario", 0)) AS valor_costo
        FROM "StockDistribucion" sd
        JOIN "Lotes" l ON l."id" = sd."id_lote"
        LEFT JOIN "UbicacionesFisicas" uf ON uf."id" = sd."id_ubicacion_fisica"
        LEFT JOIN "Ubicaciones" u ON u."id" = COALESCE(sd."id_ubicacion", uf."id_ubicacion")
        WHERE sd."esta_activo" = true
        ${filtroSucursal}
        GROUP BY l."id_producto"
    `, { replacements, type: sequelize.QueryTypes.SELECT });

    // ── 2. Movimientos del kardex desde el inicio del período ─────────────────
    const kardexRows = await sequelize.query(`
        SELECT l."id_producto",
               k."tipo_movimiento" AS tipo,
               (k."fecha" > :end) AS posterior,
               uo."id_sucursal" AS suc_origen,
               ud."id_sucursal" AS suc_destino,
               (k."id_ubicacion_origen" IS NOT NULL OR k."id_ubicacion_fisica_origen" IS NOT NULL) AS tiene_origen,
               SUM(k."cantidad") AS cantidad
        FROM "KardexMovimientos" k
        JOIN "Lotes" l ON l."id" = k."id_lote"
        LEFT JOIN "UbicacionesFisicas" ufo ON ufo."id" = k."id_ubicacion_fisica_origen"
        LEFT JOIN "Ubicaciones" uo ON uo."id" = COALESCE(k."id_ubicacion_origen", ufo."id_ubicacion")
        LEFT JOIN "UbicacionesFisicas" ufd ON ufd."id" = k."id_ubicacion_fisica_destino"
        LEFT JOIN "Ubicaciones" ud ON ud."id" = COALESCE(k."id_ubicacion_destino", ufd."id_ubicacion")
        WHERE k."esta_activo" = true
          AND k."fecha" >= :start
        GROUP BY 1, 2, 3, 4, 5, 6
    `, { replacements, type: sequelize.QueryTypes.SELECT });

    // ── 3. Ventas del período por producto (unidades base e importe) ─────────
    const ventasProductoRows = await sequelize.query(`
        SELECT dv."id_producto",
               SUM(dv."cantidad" * dv."factor_aplicado") AS unidades,
               SUM(dv."subtotal") AS importe
        FROM "Detalle_Ventas" dv
        JOIN "Ventas" v ON v."id" = dv."id_venta"
        WHERE v."esta_activo" = true
          AND dv."esta_activo" IS NOT FALSE
          AND v."createdAt" BETWEEN :start AND :end
          ${id_sucursal ? 'AND v."id_sucursal" = :id_sucursal' : ''}
        GROUP BY dv."id_producto"
    `, { replacements, type: sequelize.QueryTypes.SELECT });

    // ── 4. Armar el arqueo por producto ──────────────────────────────────────
    const porProducto = new Map();
    const registro = (id) => {
        if (!porProducto.has(id)) {
            porProducto.set(id, {
                stock_actual: 0, valor_costo_actual: 0, posterior: 0,
                ...Object.fromEntries(BUCKETS_ARQUEO.map((b) => [b, 0])),
            });
        }
        return porProducto.get(id);
    };

    stockActualRows.forEach((r) => {
        const reg = registro(r.id_producto);
        reg.stock_actual = parseFloat(r.cantidad) || 0;
        reg.valor_costo_actual = parseFloat(r.valor_costo) || 0;
    });

    kardexRows.forEach((m) => {
        const bucket = clasificarMovimientoKardex(m, id_sucursal);
        if (!bucket) return;
        const cantidad = parseFloat(m.cantidad) || 0;
        const reg = registro(m.id_producto);
        if (m.posterior) {
            reg.posterior += SIGNO_BUCKET[bucket] * cantidad;
        } else {
            reg[bucket] += cantidad;
        }
    });

    const ventasPorProducto = new Map(ventasProductoRows.map((r) => [r.id_producto, {
        unidades: parseFloat(r.unidades) || 0,
        importe: parseFloat(r.importe) || 0,
    }]));
    ventasPorProducto.forEach((_, id) => registro(id));

    const idsProducto = [...porProducto.keys()];

    const productosInfo = idsProducto.length === 0 ? [] : await Producto.findAll({
        where: { id: { [Op.in]: idsProducto }, ...(id_categoria ? { id_categoria } : {}) },
        attributes: ['id', 'nombre_comercial', 'codigo_producto', 'codigo_barras', 'stock_minimo'],
        include: [
            { model: Categoria, as: 'categoria', attributes: ['nombre'] },
            { model: db.Marca, as: 'marca', attributes: ['nombre'] },
            { model: db.UnidadMedida, as: 'unidad_medida', attributes: ['nombre', 'abreviatura'] },
        ],
    });

    // Costo del último lote: respaldo para productos que hoy no tienen stock
    const costoUltimoLote = new Map();
    if (productosInfo.length > 0) {
        const lotesRows = await sequelize.query(`
            SELECT DISTINCT ON (l."id_producto") l."id_producto", l."costo_compra_unitario"
            FROM "Lotes" l
            WHERE l."id_producto" IN (:ids)
            ORDER BY l."id_producto", l."fecha_ingreso" DESC
        `, { replacements: { ids: productosInfo.map((p) => p.id) }, type: sequelize.QueryTypes.SELECT });
        lotesRows.forEach((r) => costoUltimoLote.set(r.id_producto, parseFloat(r.costo_compra_unitario) || 0));
    }

    const productos = productosInfo.map((p) => {
        const reg = porProducto.get(p.id);
        const netoPeriodo = BUCKETS_ARQUEO.reduce((acc, b) => acc + SIGNO_BUCKET[b] * reg[b], 0);
        const stockFinal = reg.stock_actual - reg.posterior;
        const stockInicial = stockFinal - netoPeriodo;
        const costoUnitario = reg.stock_actual > 0
            ? reg.valor_costo_actual / reg.stock_actual
            : (costoUltimoLote.get(p.id) || 0);
        const venta = ventasPorProducto.get(p.id) || { unidades: 0, importe: 0 };
        const stockMinimo = parseFloat(p.stock_minimo) || 0;

        return {
            id: p.id,
            codigo: p.codigo_producto || p.codigo_barras || '',
            nombre: p.nombre_comercial,
            categoria: p.categoria?.nombre || 'Sin categoría',
            marca: p.marca?.nombre || '',
            unidad: p.unidad_medida?.abreviatura || p.unidad_medida?.nombre || '',
            stock_inicial: redondearCantidad(stockInicial),
            ingresos: redondearCantidad(reg.ingresos),
            ventas: redondearCantidad(reg.ventas),
            devoluciones: redondearCantidad(reg.devoluciones),
            anulaciones: redondearCantidad(reg.anulaciones),
            ajustes: redondearCantidad(reg.ajustes_positivos - reg.ajustes_negativos),
            traslados: redondearCantidad(reg.traslados_entrada - reg.traslados_salida),
            stock_final: redondearCantidad(stockFinal),
            stock_actual: redondearCantidad(reg.stock_actual),
            stock_minimo: stockMinimo,
            bajo_minimo: stockMinimo > 0 && stockFinal <= stockMinimo,
            unidades_vendidas_netas: redondearCantidad(reg.ventas - reg.anulaciones - reg.devoluciones),
            importe_vendido: formatCurrency(venta.importe),
            costo_unitario: formatCurrency(costoUnitario),
            valor_inicial: formatCurrency(stockInicial * costoUnitario),
            valor_final: formatCurrency(stockFinal * costoUnitario),
            tuvo_movimiento: BUCKETS_ARQUEO.some((b) => reg[b] !== 0) || venta.importe !== 0,
        };
    })
        // Fuera: productos sin stock en todo el período y sin movimientos
        .filter((p) => p.tuvo_movimiento || p.stock_inicial !== 0 || p.stock_final !== 0)
        .sort((a, b) => a.categoria.localeCompare(b.categoria, 'es') || a.nombre.localeCompare(b.nombre, 'es'));

    const sumar = (campo) => productos.reduce((acc, p) => acc + p[campo], 0);
    const resumen_inventario = {
        total_productos: productos.length,
        productos_con_movimiento: productos.filter((p) => p.tuvo_movimiento).length,
        productos_bajo_minimo: productos.filter((p) => p.bajo_minimo).length,
        productos_stock_negativo: productos.filter((p) => p.stock_final < 0 || p.stock_inicial < 0).length,
        unidades_inicial: redondearCantidad(sumar('stock_inicial')),
        unidades_ingresadas: redondearCantidad(sumar('ingresos')),
        unidades_vendidas: redondearCantidad(sumar('ventas')),
        unidades_devueltas: redondearCantidad(sumar('devoluciones') + sumar('anulaciones')),
        unidades_ajustadas: redondearCantidad(sumar('ajustes')),
        unidades_trasladadas: redondearCantidad(sumar('traslados')),
        unidades_final: redondearCantidad(sumar('stock_final')),
        valor_inicial: formatCurrency(sumar('valor_inicial')),
        valor_final: formatCurrency(sumar('valor_final')),
        importe_vendido: formatCurrency(sumar('importe_vendido')),
    };

    // ── 5. Caja: ventas cobradas por método de pago ─────────────────────────
    const whereVentas = { createdAt: { [Op.between]: [start, end] } };
    if (id_sucursal) whereVentas.id_sucursal = id_sucursal;

    const ventas = await Venta.findAll({
        where: { ...whereVentas, esta_activo: true },
        attributes: ['id', 'subtotal', 'monto_descuento_global', 'total', 'cambio_entregado'],
        include: [{ model: PagoVenta, as: 'pagos', attributes: ['metodo_pago', 'monto'] }],
    });

    const porMetodo = Object.fromEntries(METODOS_PAGO_VALIDOS.map((m) => [m, 0]));
    let subtotalVentas = 0, descuentosVentas = 0, totalVentas = 0, totalCobrado = 0;

    ventas.forEach((v) => {
        subtotalVentas += parseFloat(v.subtotal) || 0;
        descuentosVentas += parseFloat(v.monto_descuento_global) || 0;
        totalVentas += parseFloat(v.total) || 0;

        let cambioAplicado = false;
        (v.pagos || []).forEach((p) => {
            let monto = parseFloat(p.monto) || 0;
            if (p.metodo_pago === 'EFECTIVO' && !cambioAplicado) {
                monto -= parseFloat(v.cambio_entregado || 0);
                cambioAplicado = true;
            }
            porMetodo[p.metodo_pago] = (porMetodo[p.metodo_pago] || 0) + monto;
            totalCobrado += monto;
        });
    });

    const anuladasAgg = await Venta.findOne({
        where: { ...whereVentas, esta_activo: false },
        attributes: [
            [fn('COUNT', col('Venta.id')), 'cantidad'],
            [fn('SUM', col('Venta.total')), 'total'],
        ],
        raw: true,
    });

    const whereDevol = { createdAt: { [Op.between]: [start, end] }, estado: 'COMPLETADA', esta_activo: true };
    if (id_sucursal) whereDevol.id_sucursal = id_sucursal;
    const devolucionesRows = await Devolucion.findAll({
        where: whereDevol,
        attributes: [
            'tipo',
            [fn('COUNT', col('Devolucion.id')), 'cantidad'],
            [fn('SUM', col('monto_devuelto')), 'devuelto'],
            [fn('SUM', col('monto_diferencia')), 'diferencia'],
        ],
        group: ['tipo'],
        raw: true,
    });

    let cantDevoluciones = 0, montoDevuelto = 0, diferenciaCambios = 0;
    devolucionesRows.forEach((d) => {
        cantDevoluciones += parseInt(d.cantidad) || 0;
        if (d.tipo === 'DEVOLUCION') montoDevuelto += parseFloat(d.devuelto) || 0;
        if (d.tipo === 'CAMBIO') diferenciaCambios += parseFloat(d.diferencia) || 0;
    });

    const sumarMovimientos = async (tipo) => {
        const where = { tipo, esta_activo: true, fecha: { [Op.between]: [start, end] } };
        if (id_sucursal) where.sucursalId = id_sucursal;
        const agg = await Movimiento.findOne({
            where,
            attributes: [[fn('SUM', col('Movimiento.monto')), 'total']],
            raw: true,
        });
        return parseFloat(agg?.total || 0);
    };
    const otrosIngresos = await sumarMovimientos('INGRESO');
    const egresos = await sumarMovimientos('EGRESO');

    const caja = {
        cantidad_ventas: ventas.length,
        subtotal: formatCurrency(subtotalVentas),
        descuentos: formatCurrency(descuentosVentas),
        total_ventas: formatCurrency(totalVentas),
        por_metodo: Object.fromEntries(Object.entries(porMetodo).map(([k, v]) => [k, formatCurrency(v)])),
        total_cobrado: formatCurrency(totalCobrado),
        devoluciones: formatCurrency(montoDevuelto),
        diferencia_cambios: formatCurrency(diferenciaCambios),
        otros_ingresos: formatCurrency(otrosIngresos),
        egresos: formatCurrency(egresos),
        balance_neto: formatCurrency(totalCobrado + diferenciaCambios - montoDevuelto + otrosIngresos - egresos),
    };

    const control = {
        anuladas: {
            cantidad: parseInt(anuladasAgg?.cantidad) || 0,
            valor_total: formatCurrency(anuladasAgg?.total),
        },
        devoluciones: {
            cantidad: cantDevoluciones,
            monto: formatCurrency(montoDevuelto),
        },
        descuentos_otorgados: formatCurrency(descuentosVentas),
    };

    // ── 6. Sesiones de caja del período ──────────────────────────────────────
    const whereSesion = { fecha_apertura: { [Op.between]: [start, end] } };
    if (id_sucursal) whereSesion.id_sucursal = id_sucursal;

    const sesiones = await SesionCaja.findAll({
        where: whereSesion,
        include: [{ model: Empleado, as: 'empleado', attributes: ['nombre', 'apellido_paterno'] }],
        order: [['fecha_apertura', 'ASC']],
    });

    const ventasPorSesion = new Map();
    if (sesiones.length > 0) {
        const rows = await Venta.findAll({
            where: { id_sesion_caja: { [Op.in]: sesiones.map((s) => s.id) }, esta_activo: true },
            attributes: ['id_sesion_caja', [fn('COUNT', col('Venta.id')), 'cantidad'], [fn('SUM', col('Venta.total')), 'total']],
            group: ['id_sesion_caja'],
            raw: true,
        });
        rows.forEach((r) => ventasPorSesion.set(r.id_sesion_caja, r));
    }

    const sesiones_caja = sesiones.map((s) => {
        const teorico = parseFloat(s.monto_teorico) || 0;
        const cierre = parseFloat(s.monto_cierre) || 0;
        const v = ventasPorSesion.get(s.id);
        return {
            id: s.id,
            fecha_apertura: s.fecha_apertura,
            fecha_cierre: s.fecha_cierre,
            estado: s.estado,
            cajero: `${s.empleado?.nombre || ''} ${s.empleado?.apellido_paterno || ''}`.trim(),
            monto_apertura: formatCurrency(s.monto_apertura),
            monto_teorico: formatCurrency(teorico),
            monto_cierre: formatCurrency(cierre),
            diferencia: s.estado === 'CERRADA' ? formatCurrency(cierre - teorico) : null,
            cantidad_ventas: parseInt(v?.cantidad) || 0,
            total_ventas: formatCurrency(v?.total),
        };
    });

    const sucursal = id_sucursal ? await Sucursal.findByPk(id_sucursal, { attributes: ['nombre'] }) : null;

    return {
        periodo: { desde: rango.desde, hasta: rango.hasta },
        sucursal: sucursal?.nombre || null,
        resumen_inventario,
        productos,
        caja,
        control,
        sesiones_caja,
    };
};
